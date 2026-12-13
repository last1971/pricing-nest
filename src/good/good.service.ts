import { ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Good, GoodDocument } from './schemas/good.schema';
import { AnyBulkWriteOperation, Model } from 'mongoose';
import { GoodDto } from './dtos/good.dto';
import { omit, pick, find, isEqual } from 'lodash';
import { Source } from './dtos/source.enum';
import { PriceRequestDto } from '../price/dtos/price.request.dto';
import { SupplierDto } from '../supplier/supplier.dto';
import { SupplierService } from '../supplier/supplier.service';
import { alias } from '../helpers';
import { ModelToDto } from '../decorators/model.to.dto';
import { isString } from 'lodash';
import { SetGoodIdDto } from './dtos/set.good.id.dto';
import { ParameterDto } from './dtos/parameter.dto';
import { ParameterDocument } from './schemas/parameter.schema';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { BindShopGoodDto, SHOP_GOOD_ALIAS } from './dtos/bind.shop.good.dto';

@Injectable()
export class GoodService {
    private dbSuppliers: SupplierDto[];
    private allSuppliers: SupplierDto[];
    private logger = new Logger(GoodService.name);
    constructor(
        @InjectModel(Good.name) private goodModel: Model<GoodDocument>,
        private supplierService: SupplierService,
        private configService: ConfigService,
    ) {}
    async onModuleInit() {
        this.dbSuppliers = await this.supplierService.dbOnly();
        this.allSuppliers = await this.supplierService.all();
    }
    async createOrUpdate(good: GoodDto): Promise<void> {
        // A live lookup can sit in the queue until after a newer supplier feed was published.
        const observedAt = good.source === Source.Api && good.updatedAt ? new Date(good.updatedAt) : null;
        const identity = pick(good, ['code', 'supplier']);
        const filter = this.availableAt(identity, observedAt);
        good.source = Source.Db;
        good.alias = alias(good.alias);
        let newGood: GoodDocument;
        try {
            newGood = await this.goodModel.findOneAndUpdate(
                filter,
                omit(good, ['code', 'supplier', 'parameters', 'goodId']),
                { upsert: true, new: true },
            );
        } catch (error) {
            // The unique supplier/code index rejects an upsert excluded by the freshness filter.
            if (observedAt && error?.code === 11000 &&
                await this.goodModel.exists({ ...identity, catalogStockSeenAt: { $gt: observedAt } })) return;
            throw error;
        }
        if (!newGood) {
            this.logger.debug(`Not good with code: ${good.code} & supplier: ${good.supplier}`);
        } else if (good.parameters) {
            await this.setParameters(newGood, good.parameters, observedAt);
        }
    }
    private availableAt<T>(identity: T, observedAt?: Date) {
        return observedAt
            ? { ...identity, $or: [{ catalogStockSeenAt: null }, { catalogStockSeenAt: { $lte: observedAt } }] }
            : identity;
    }

    /** Full supplier source snapshot: replace its fields, preserving client goodId mappings. */
    async upsertCatalogBatch(goods: GoodDto[], snapshotStartedAt?: Date): Promise<void> {
        const operations: AnyBulkWriteOperation<GoodDocument>[] = [];
        for (const good of goods) {
            const filter = { supplier: good.supplier, code: good.code };
            const normalized = new this.goodModel(good).toObject();
            const fields = {
                alias: alias(good.alias),
                source: Source.Db,
                warehouses: normalized.warehouses,
                updatedAt: snapshotStartedAt ?? good.updatedAt,
            };
            const parameters = normalized.parameters ?? [];
            if (!snapshotStartedAt) {
                operations.push({ updateOne: {
                    filter, update: { $set: { ...fields, parameters }, $setOnInsert: { id: good.id } }, upsert: true,
                } });
                continue;
            }

            // A live lookup may finish during download. Record that the code was in this file
            // without replacing newer availability. Merge only the parameters owned by the feed.
            const keepNewer = { $gt: ['$updatedAt', snapshotStartedAt] };
            const otherParameters = { $filter: {
                input: { $ifNull: ['$parameters', []] },
                cond: { $not: [{ $in: ['$$this.name', { $literal: parameters.map(parameter => parameter.name) }] }] },
            } };
            operations.push({ updateOne: {
                filter, upsert: true, timestamps: false,
                update: [
                    { $replaceWith: { $mergeObjects: [
                        '$$ROOT',
                        { $cond: [keepNewer, {}, { $literal: fields }] },
                        {
                            id: { $ifNull: ['$id', good.id] },
                            createdAt: { $ifNull: ['$createdAt', snapshotStartedAt] },
                            catalogStockSeenAt: { $max: ['$catalogStockSeenAt', snapshotStartedAt] },
                            parameters: { $cond: [
                                keepNewer, '$parameters', { $concatArrays: [otherParameters, { $literal: parameters }] },
                            ] },
                        },
                    ] } },
                ],
            } });
        }
        if (operations.length === 0) return;
        try {
            await this.goodModel.bulkWrite(operations, { ordered: true });
        } catch (error) {
            if (!snapshotStartedAt || error?.code !== 11000) throw error;
            // Another writer may have inserted the same identity during the initial upsert.
            // Replaying the same dated operations is safe and a persistent conflict is surfaced.
            await this.goodModel.bulkWrite(operations, { ordered: true });
        }
    }

    async activeCatalogSize(supplier: string): Promise<number> {
        return this.goodModel.countDocuments({ supplier, catalogStockSeenAt: { $exists: true }, 'warehouses.0': { $exists: true } });
    }

    /** Retire only former feed offers after every batch of the new file has been published. */
    async clearMissingCatalogStock(supplier: string, snapshotStartedAt: Date): Promise<number> {
        const result = await this.goodModel.updateMany(
            {
                supplier, catalogStockSeenAt: { $lt: snapshotStartedAt }, updatedAt: { $lt: snapshotStartedAt },
                'warehouses.0': { $exists: true },
            },
            { $set: { warehouses: [], updatedAt: snapshotStartedAt, catalogStockSeenAt: snapshotStartedAt } },
            { timestamps: false },
        );
        return result.modifiedCount;
    }

    async setParameters(newGood: GoodDocument, setParameters: ParameterDto[], observedAt?: Date): Promise<void> {
        const parameters: ParameterDto[] = newGood.parameters
            ? (newGood.parameters.map((parameter: ParameterDocument) => {
                  const { _id, __v, unit, ...rest } = parameter.toObject();
                  return {
                      ...rest,
                      ...(unit ? { unit: String(unit) } : {}),
                  } as ParameterDto;
              }) as ParameterDto[])
            : [];
        let modified = false;
        setParameters.forEach((parameter) => {
            const { name } = parameter;
            const newParameter: ParameterDto = find(parameters, { name });
            if (!newParameter) {
                parameters.push(parameter);
                modified = true;
            } else if (!isEqual(newParameter, parameter)) {
                Object.assign(newParameter, parameter);
                modified = true;
            }
        });
        if (modified) {
            const identity = pick(newGood.toObject(), ['code', 'supplier']);
            const filter = this.availableAt(identity, observedAt);
            await this.goodModel.findOneAndUpdate(filter, {
                $set: { parameters },
            });
        }
    }
    @ModelToDto(GoodDto)
    async find(filter: any): Promise<GoodDto[]> {
        if (filter.alias && isString(filter.alias)) {
            filter.alias = { $regex: new RegExp(alias(filter.alias), 'i') };
        }
        return this.goodModel.find(filter);
    }

    /**
     * Товары одного поставщика постранично (сайт заводит карточки и обновляет цены пачками): по alias поставщика,
     * сортировка по коду, inStock — только с остатком хотя бы на одном складе. Неизвестный alias — пустой список.
     */
    @ModelToDto(GoodDto)
    async findBySupplierAlias(alias: string, skip: number, limit: number, inStock: boolean): Promise<GoodDto[]> {
        const supplier = this.allSuppliers.find((s) => s.alias === alias);
        if (!supplier) return [];
        const filter: any = { supplier: supplier.id };
        if (inStock) filter['warehouses.quantity'] = { $gt: 0 };
        const docs = await this.goodModel.find(filter).sort({ code: 1 }).skip(skip).limit(limit);
        return docs as unknown as GoodDto[];
    }

    // Товары поставщика по его кодам (для живого остатка корзины)
    @ModelToDto(GoodDto)
    async findBySupplierCodes(alias: string, codes: string[]): Promise<GoodDto[]> {
        const supplier = this.allSuppliers.find((s) => s.alias === alias);
        if (!supplier || codes.length === 0) return [];
        const docs = await this.goodModel.find({ supplier: supplier.id, code: { $in: codes } });
        return docs as unknown as GoodDto[];
    }

    @ModelToDto(GoodDto)
    async findByIds(ids: string[]): Promise<GoodDto[]> {
        return this.goodModel.find({ id: { $in: ids } });
    }
    @ModelToDto(GoodDto)
    async search(priceRequestDto: PriceRequestDto): Promise<GoodDto[]> {
        const searchSuppliers = priceRequestDto.dbOnly ? this.allSuppliers : this.dbSuppliers;
        const suppliers = priceRequestDto.suppliers
            ? searchSuppliers.filter((supplier) => priceRequestDto.suppliers.includes(supplier.id))
            : searchSuppliers;
        return this.goodModel.find({
            supplier: { $in: suppliers.map((supplier) => supplier.id) },
            alias: { $regex: new RegExp(alias(priceRequestDto.search), 'i') },
        });
    }
    async setGood(setGoodDto: SetGoodIdDto): Promise<boolean> {
        // Shop bindings must use the authenticated, non-replacing endpoint.
        if (setGoodDto.supplierAlias === SHOP_GOOD_ALIAS) return false;
        const supplier = await this.supplierService.alias(setGoodDto.supplierAlias);
        if (!supplier || !supplier.supplierCodes) return false;
        return this.writeGoodLink(supplier.id, setGoodDto.supplierGoodId, setGoodDto.goodId, true);
    }

    async bindShopGood(dto: BindShopGoodDto): Promise<boolean> {
        const supplier = await this.supplierService.alias(SHOP_GOOD_ALIAS);
        if (!supplier?.supplierCodes || Object.keys(supplier.supplierCodes).length === 0) {
            throw new ServiceUnavailableException('Shop supplier codes are not configured');
        }
        if (await this.writeGoodLink(supplier.id, dto.supplierGoodId, dto.goodId, false)) return true;
        if (!(await this.goodModel.exists({ id: dto.supplierGoodId }))) {
            throw new NotFoundException('Pricing product not found');
        }
        throw new ConflictException('Product already has a different shop link or invalid link data');
    }

    private async writeGoodLink(
        targetId: string,
        supplierGoodId: string,
        goodId: string,
        allowReplace: boolean,
    ): Promise<boolean> {
        const key = `goodId.${targetId}`;
        const result = await this.goodModel.updateOne(
            {
                id: supplierGoodId,
                $and: [
                    { $expr: { $in: [{ $type: '$goodId' }, ['missing', 'null', 'object']] } },
                    ...(!allowReplace ? [{ $or: [{ [key]: null }, { [key]: goodId }] }] : []),
                ],
            },
            [
                {
                    $set: {
                        // Merge on the server so concurrent changes to other targets survive.
                        // A pipeline also handles legacy null/missing goodId without a separate write.
                        goodId: { $mergeObjects: [{ $ifNull: ['$goodId', {}] }, { $literal: { [targetId]: goodId } }] },
                    },
                },
            ],
        );
        return result.matchedCount === 1;
    }

    @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
    async clearWarehousesForOldGoods(): Promise<void> {
        const cleanupDays = this.configService.get<number>('CLEANUP_DAYS');
        const targetDate = new Date();
        targetDate.setDate(targetDate.getDate() - cleanupDays);
        try {
            // Выполняем массовое обновление записей, у которых updatedAt старше чем cleanupDays дней назад
            const result = await this.goodModel.updateMany(
                { updatedAt: { $lt: targetDate } }, // Условие: updatedAt старше чем cleanupDays дней назад
                { $set: { warehouses: [] } }, // Обновляем поле warehouses на пустой массив
            );

            this.logger.log(`Updated ${result.matchedCount} goods with empty warehouses.`);
        } catch (error) {
            this.logger.error('Failed to update goods:', error);
            throw error;
        }
    }
}
