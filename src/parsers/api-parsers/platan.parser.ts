import { AbstractParser } from './abstract.parser';
import { GoodDto } from '../../good/dtos/good.dto';
import { defer, firstValueFrom, Observable, mergeMap, retry, throwError, timer } from 'rxjs';
import { AxiosError, AxiosResponse } from 'axios';
import * as crypto from 'crypto';
import { Source } from '../../good/dtos/source.enum';
import { platanPriceTiers } from '../platan.prices';
import { parseStringPromise } from 'xml2js';
import { isString } from 'lodash';
import { WarehouseDto } from '../../good/dtos/warehouse.dto';
import { DateTime } from 'luxon';
import { repairSupplierJson } from './repair-json';
import { ApiResponseDto } from './api.response.dto';

export class PlatanParser extends AbstractParser {
    private requestController?: AbortController;
    private pendingError?: Promise<void>;

    getAlias(): string {
        return 'platan';
    }

    getCurrencyAlfa(): string {
        return 'RUB';
    }

    getFromHttp(response: ApiResponseDto): Promise<ApiResponseDto> {
        this.requestController = new AbortController();
        this.pendingError = undefined;
        return super.getFromHttp(response);
    }

    obtainError(error: Error, response: ApiResponseDto): Promise<void> {
        if (!this.pendingError) {
            // Таймаут и отмена того же GET должны записать одну ошибку.
            this.pendingError = super.obtainError(error, response);
            this.requestController?.abort();
        }
        return this.pendingError;
    }

    private getPrices(url: string, params?: { search: string }): Observable<AxiosResponse> {
        const signal = this.requestController?.signal;
        return defer(() => {
            signal?.throwIfAborted();
            return this.parsers.getHttp().get(url, { params, signal, transformResponse: (data) => data });
        }).pipe(
            retry({
                count: 1,
                delay: (error: AxiosError) =>
                    error.code === 'ECONNRESET' && !error.response && !signal?.aborted
                        ? timer(250)
                        : throwError(() => error),
            }),
        );
    }

    async getResponse(): Promise<Observable<AxiosResponse<any, any>>> {
        const platan = await this.parsers.getVault().get('platan');
        return this.getPrices(platan.URL as string, { search: this.search });
    }
    protected async dealerResponse(codes: string[]): Promise<Observable<AxiosResponse>> {
        const { LOGIN, PASS } = await this.parsers.getVault().get('platan');
        if (!LOGIN || !PASS) throw new Error('Platan dealer credentials are missing');
        // shop.platan.ru returns public prices even with a valid signature. Only XML includes the authenticated user.
        const url = new URL('https://www.platan.ru/shop/export/price.xml');
        url.searchParams.set('login', String(LOGIN));
        codes.forEach((code) => url.searchParams.append('id', code));
        url.searchParams.set(
            'sha1',
            crypto
                .createHash('sha1')
                .update([LOGIN, ...codes, PASS].join(';'))
                .digest('hex')
                .toUpperCase(),
        );
        return this.getPrices(url.toString()).pipe(
            mergeMap(async (response) => {
                const { items } = await parseStringPromise(response.data, { explicitArray: false });
                if (items?.$?.user !== String(LOGIN)) throw new Error('Platan did not confirm dealer prices');
                const rows = items.item ? ([] as any[]).concat(items.item) : [];
                return { ...response, data: rows };
            }),
        );
    }

    async parseResponse(response: any): Promise<GoodDto[]> {
        const data = isString(response) ? repairSupplierJson(response) : response;
        const retails = new Map<string, any>(data.items.map((item) => [String(item.NOM_N), item]));
        if (!retails.size) return [];
        const wholesale = await firstValueFrom(await this.dealerResponse([...retails.keys()]));
        return this.dealerGoods(wholesale.data, retails);
    }

    protected dealerGoods(rows: any[], retails?: Map<string, any>): GoodDto[] {
        const goods: GoodDto[] = [];
        for (const item of rows) {
            const code = String(item.NOM_N);
            if (!/^\d+$/.test(code) || !item.NAME || !item.EI_NAME) continue;
            const stock = Number(item.QUANTY);
            const transit = Number(item.PRIHOD);
            if (
                item.QUANTY == null ||
                item.PRIHOD == null ||
                (!String(item.QUANTY).trim() && !String(item.PRIHOD).trim()) ||
                !Number.isFinite(stock) ||
                stock < 0 ||
                !Number.isFinite(transit) ||
                transit < 0
            )
                continue;
            const warehouses: WarehouseDto[] = [];
            if (stock > 0 || transit > 0) {
                // Платан передаёт 0.00, когда кратность или минимум не ограничены.
                const minimum = orderLimit(item.MINSOSKL);
                const multiple = orderLimit(item.KRATNOST);
                if (minimum === undefined || multiple === undefined) continue;
                const prices = this.tiers(item, minimum);
                if (!prices.length || prices[0].min > minimum) continue;
                const retail = retails?.get(code);
                if (retail) prices.push(...this.tiers(retail, minimum, true));
                const days = this.getSupplier().deliveryTime;
                if (stock > 0)
                    warehouses.push({
                        name: 'CENTER',
                        quantity: stock,
                        deliveryTime: days,
                        multiple,
                        prices,
                        options: { location_id: 'Одинцово' },
                    });
                if (transit > 0) {
                    const lead = arrivalDays(item.PRIHOD_DATE);
                    if (lead == null) continue;
                    warehouses.push({
                        name: 'TRANSIT',
                        quantity: transit,
                        deliveryTime: days + lead,
                        multiple,
                        prices,
                        options: { location_id: 'Транзит' },
                    });
                }
            }
            goods.push(
                new GoodDto({
                    updatedAt: new Date(),
                    source: Source.Api,
                    alias: item.NAME,
                    code,
                    supplier: this.getSupplier().id,
                    warehouses,
                    parameters: [
                        { name: 'name', stringValue: item.NAME },
                        { name: 'producer', stringValue: item.MANUFAC },
                        { name: 'unit', stringValue: item.EI_NAME },
                        {
                            name: 'packageQuantity',
                            numericValue: Number(item.QUANTY_PACK) || 1,
                            ...(item.EI_NAME === 'шт' ? { unit: this.parsers.getPiece().id } : {}),
                        },
                    ],
                }),
            );
        }
        return goods;
    }

    private tiers(item: any, minimum: number, retail = false) {
        const quotes: [number, number][] = [];
        for (let i = 1; i <= 5; i++) {
            quotes.push([Number(item['QUANTY_' + i]), Number(item['PRICE_' + i])]);
        }
        return platanPriceTiers(quotes, minimum, this.getCurrency().id, item.EI_NAME, retail);
    }
}

function orderLimit(value: string | number): number | undefined {
    if (value == null) return;
    const limit = Number(value);
    return Number.isFinite(limit) && limit >= 0 ? limit || 1 : undefined;
}

function arrivalDays(value: string): number | undefined {
    if (!value) return;
    const zone = 'Europe/Moscow';
    const today = DateTime.now().setZone(zone).startOf('day');
    const withYear = value.length > 5;
    let date = DateTime.fromFormat(withYear ? value : value + '.' + today.year, 'dd.MM.yyyy', { zone });
    if (!date.isValid) return;
    if (!withYear && date < today.minus({ months: 6 })) date = date.plus({ years: 1 });
    return Math.max(0, Math.round(date.diff(today, 'days').days));
}
