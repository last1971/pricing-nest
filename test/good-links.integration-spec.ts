import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getModelToken } from '@nestjs/mongoose';
import mongoose, { Connection, Model, Types } from 'mongoose';
import request from 'supertest';
import { GoodController } from '../src/good/good.controller';
import { GoodService } from '../src/good/good.service';
import { Good, GoodSchema } from '../src/good/schemas/good.schema';
import { ShopGoodLinkGuard } from '../src/good/shop.good.link.guard';
import { SupplierService } from '../src/supplier/supplier.service';
import { Supplier, SupplierSchema } from '../src/supplier/supplier.schema';
import { SupplierSeed } from '../src/supplier/supplier.seed';
import { SupplierCodesPipe } from '../src/pipes/supplier.codes.pipe';
import { ApplySupplier } from '../src/helpers';
import { GoodDto } from '../src/good/dtos/good.dto';

// Dedicated disposable MongoDB only. No AppModule, .env, seed bootstrap, queues or parsers.
describe('Product links through HTTP and real MongoDB', () => {
    const optId = new Types.ObjectId('645268b63c58886d0fb973eb');
    const shopId = new Types.ObjectId('645268b63c58886d0fb973ed');
    const sourceId = new Types.ObjectId('645268b63c58886d0fb973e3');
    const id = 'a8b148ea9354ded9268590567f7f787a';
    const token = 'local-integration-test-only';
    let connection: Connection;
    let goods: Model<Good>;
    let suppliers: Model<Supplier>;
    let service: GoodService;
    let supplierService: SupplierService;
    let app: INestApplication;
    const config = new ConfigService({ SHOP_GOOD_LINK_TOKEN: token });

    beforeAll(async () => {
        const uri = process.env.GOOD_LINK_TEST_MONGO;
        if (!uri || !/^mongodb:\/\/(127\.0\.0\.1|pricing-link-mongo):27017\/pricing_link_test_[a-z0-9_]+$/.test(uri)) {
            throw new Error('GOOD_LINK_TEST_MONGO must name an isolated local pricing_link_test_ database');
        }
        connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
        if ((await connection.db.listCollections().toArray()).length) {
            await connection.close();
            connection = undefined;
            throw new Error('Test database must be empty');
        }
        goods = connection.model(Good.name, GoodSchema);
        suppliers = connection.model(Supplier.name, SupplierSchema);
        supplierService = new SupplierService(suppliers as any, {} as any, {} as any, {} as any);
        const module = await Test.createTestingModule({
            controllers: [GoodController],
            providers: [
                GoodService,
                ShopGoodLinkGuard,
                { provide: getModelToken(Good.name), useValue: goods },
                { provide: SupplierService, useValue: supplierService },
                { provide: ConfigService, useValue: config },
            ],
        }).compile();
        app = module.createNestApplication();
        app.useGlobalPipes(new ValidationPipe({ transform: true }));
        await app.listen(0, '127.0.0.1');
        service = module.get(GoodService);
    });

    beforeEach(async () => {
        config.set('SHOP_GOOD_LINK_TOKEN', token);
        await goods.deleteMany({});
        await suppliers.deleteMany({});
        await suppliers.insertMany([
            {
                _id: optId,
                alias: 'elcopro',
                deliveryTime: 1,
                supplierCodes: {
                    [String(sourceId)]: '857',
                    '857': String(sourceId),
                    [String(optId)]: '0',
                    '0': String(optId),
                },
            },
            {
                _id: shopId,
                alias: 'electronica',
                deliveryTime: 1,
                supplierCodes: { [String(sourceId)]: '1857', '1857': String(sourceId) },
            },
            { _id: sourceId, alias: 'compel', deliveryTime: 1 },
        ]);
        // Match stored legacy documents: GoodSchema intentionally has _id:false.
        await goods.collection.insertOne({
            id,
            supplier: String(sourceId),
            code: '00002435',
            alias: 'testpart',
            warehouses: [],
            goodId: { [String(optId)]: '496313' },
        });
    });

    afterAll(async () => {
        if (app) await app.close();
        if (connection) {
            await connection.dropDatabase();
            await connection.close();
        }
    });

    const readLinks = async () => (await goods.findOne({ id }).lean()).goodId;
    const bind = (goodId = '900001', extra = {}) =>
        request(app.getHttpServer())
            .post('/good/shop-good-id')
            .set('x-shop-good-link-token', token)
            .send({ supplierGoodId: id, goodId, ...extra });
    const manual = (goodId = '496314', supplierAlias = 'elcopro', supplierGoodId = id) =>
        request(app.getHttpServer()).post('/good/good-id').query({ supplierAlias, supplierGoodId, goodId });

    it('persists a second mapping and reads each system independently', async () => {
        await bind().expect(201, { result: true });
        expect(await readLinks()).toEqual({ [String(optId)]: '496313', [String(shopId)]: '900001' });
        for (const [alias, expectedSupplier, expectedGood] of [
            ['elcopro', '857', '496313'],
            ['electronica', '1857', '900001'],
        ]) {
            const row = await goods.findOne({ id }).lean();
            const good = new GoodDto({
                id: row.id,
                code: row.code,
                supplier: String(row.supplier),
                goodId: row.goodId,
            });
            new ApplySupplier(good, await supplierService.alias(alias)).execute();
            expect([good.supplier, good.goodId]).toEqual([expectedSupplier, expectedGood]);
        }
    });

    it('retains manual Elcopro relinking, the query protocol and both supplier directions', async () => {
        const before = await suppliers.findById(optId).lean();
        await bind().expect(201);
        await manual().expect(201, { result: true });
        await manual('496315').expect(201, { result: true });
        expect(await readLinks()).toEqual({ [String(optId)]: '496315', [String(shopId)]: '900001' });
        expect((await suppliers.findById(optId).lean()).supplierCodes).toEqual(before.supplierCodes);
        const converted = await new SupplierCodesPipe(supplierService).transform(
            { supplierAlias: 'elcopro', suppliers: ['857'] } as any,
            {} as any,
        );
        expect(converted.suppliers).toEqual([String(sourceId)]);
    });

    it('retries a lost response without another product or a different link', async () => {
        await bind().expect(201);
        await bind().expect(201, { result: true });
        expect(await goods.countDocuments()).toBe(1);
        expect((await readLinks())[String(shopId)]).toBe('900001');
        await bind('900002').expect(409);
        expect((await readLinks())[String(shopId)]).toBe('900001');
    });

    it('allows one winner for concurrent different shop codes', async () => {
        const responses = await Promise.all([bind('900001'), bind('900002')]);
        expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
        const winner = responses.findIndex((r) => r.status === 201);
        expect((await readLinks())[String(shopId)]).toBe(winner === 0 ? '900001' : '900002');
        expect(await goods.countDocuments()).toBe(1);
    });

    it('allows concurrent retries with the same code', async () => {
        const responses = await Promise.all(Array.from({ length: 10 }, () => bind()));
        expect(responses.every((r) => r.status === 201 && r.body.result === true)).toBe(true);
        expect(await readLinks()).toEqual({ [String(optId)]: '496313', [String(shopId)]: '900001' });
    });

    it('preserves concurrent opt and shop writes', async () => {
        await Promise.all([manual().expect(201), bind().expect(201)]);
        expect(await readLinks()).toEqual({ [String(optId)]: '496314', [String(shopId)]: '900001' });
    });

    it.each(['missing', 'null', 'empty', 'null-target'])('handles %s legacy mappings', async (shape) => {
        if (shape === 'missing') await goods.updateOne({ id }, { $unset: { goodId: '' } });
        else
            await goods.updateOne(
                { id },
                { $set: { goodId: shape === 'null' ? null : shape === 'empty' ? {} : { [String(shopId)]: null } } },
            );
        await bind().expect(201, { result: true });
        await manual().expect(201, { result: true });
        expect(await readLinks()).toEqual({ [String(optId)]: '496314', [String(shopId)]: '900001' });
    });

    it.each(['unexpected legacy value', [null], [{}]])('does not erase malformed stored mappings %j', async (value) => {
        await goods.updateOne({ id }, { $set: { goodId: value } });
        await bind().expect(409);
        await manual().expect(201, { result: false });
        expect(await readLinks()).toEqual(value);
    });

    it('reports missing products without creating them', async () => {
        await bind('900001', { supplierGoodId: 'b'.repeat(32) }).expect(404);
        await manual('1', 'elcopro', 'b'.repeat(32)).expect(201, { result: false });
        await manual('1', 'unknown').expect(201, { result: false });
        expect(await goods.countDocuments()).toBe(1);
    });

    it('requires authentication and remains disabled without a token', async () => {
        await request(app.getHttpServer())
            .post('/good/shop-good-id')
            .send({ supplierGoodId: id, goodId: '1' })
            .expect(401);
        await request(app.getHttpServer())
            .post('/good/shop-good-id')
            .set('x-shop-good-link-token', 'wrong')
            .send({ supplierGoodId: id, goodId: '1' })
            .expect(401);
        config.set('SHOP_GOOD_LINK_TOKEN', undefined);
        delete process.env.SHOP_GOOD_LINK_TOKEN;
        await bind().expect(503);
        expect(await readLinks()).toEqual({ [String(optId)]: '496313' });
        await manual().expect(201, { result: true });
    });

    it('cannot bypass shop conflict/authentication through the legacy endpoint', async () => {
        await bind().expect(201);
        await manual('999999', 'electronica').expect(201, { result: false });
        expect((await readLinks())[String(shopId)]).toBe('900001');
    });

    it('requires shop setup but never changes supplier maps itself', async () => {
        await suppliers.updateOne({ _id: shopId }, { $unset: { supplierCodes: '' } });
        await bind().expect(503);
        expect((await suppliers.findById(shopId).lean()).supplierCodes).toBeUndefined();
    });

    it.each([
        { goodId: '' },
        { goodId: 1 },
        { goodId: { $ne: null } },
        { goodId: '-1' },
        { supplierGoodId: 'bad' },
        { supplierAlias: 'elcopro' },
    ])('rejects invalid/scope-changing input %j', async (input) => {
        await bind('900001', input).expect(400);
        expect(await readLinks()).toEqual({ [String(optId)]: '496313' });
    });

    it('price refresh preserves both links', async () => {
        await bind().expect(201);
        await service.createOrUpdate(
            new GoodDto({
                id,
                supplier: String(sourceId),
                code: '00002435',
                alias: 'newname',
                warehouses: [],
                goodId: {},
            }),
        );
        await service.upsertCatalogBatch([
            new GoodDto({
                id,
                supplier: String(sourceId),
                code: '00002435',
                alias: 'catalogname',
                warehouses: [],
                updatedAt: new Date(),
                goodId: {},
            }),
        ]);
        expect(await readLinks()).toEqual({ [String(optId)]: '496313', [String(shopId)]: '900001' });
    });

    it('repeated supplier seeding keeps both opt directions and shop/product mappings', async () => {
        await bind().expect(201);
        const seed = new SupplierSeed(suppliers as any);
        const input = { alias: 'elcopro', codes: { compel: '857', elcopro: '0' } };
        await seed.seedCodes(input);
        await seed.seedCodes(input);
        expect((await suppliers.findById(optId).lean()).supplierCodes).toEqual({
            [String(sourceId)]: '857',
            '857': String(sourceId),
            [String(optId)]: '0',
            '0': String(optId),
        });
        expect((await suppliers.findById(shopId).lean()).supplierCodes).toEqual({
            [String(sourceId)]: '1857',
            '1857': String(sourceId),
        });
        expect(await readLinks()).toEqual({ [String(optId)]: '496313', [String(shopId)]: '900001' });
    });

    it('full supplier startup seed can run twice without losing shop configuration or links', async () => {
        await bind().expect(201);
        const seed = new SupplierSeed(suppliers as any);
        await seed.execute();
        await seed.execute();
        const opt = (await suppliers.findById(optId).lean()).supplierCodes;
        expect(opt[String(sourceId)]).toBe('857');
        expect(opt['857']).toBe(String(sourceId));
        expect(opt[String(optId)]).toBe('0');
        expect(opt['0']).toBe(String(optId));
        expect((await suppliers.findById(shopId).lean()).supplierCodes).toEqual({
            [String(sourceId)]: '1857', '1857': String(sourceId),
        });
        expect(await readLinks()).toEqual({ [String(optId)]: '496313', [String(shopId)]: '900001' });
        await bind().expect(201, { result: true });
    });
});
