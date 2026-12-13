import { of } from 'rxjs';
import { Builder } from 'xml2js';
import { createHash } from 'crypto';
import { PriceService } from './price.service';
import { GoodService } from '../good/good.service';
import { ParsersService } from '../parsers/parsers.service';
import { Source } from '../good/dtos/source.enum';

const row = {
    NOM_N: '42',
    NAME: 'diode',
    EI_NAME: 'шт',
    MINSOSKL: '20',
    KRATNOST: '2',
    QUANTY: '80',
    PRIHOD: '',
    QUANTY_1: '1',
    PRICE_1: '11',
    QUANTY_2: '20',
    PRICE_2: '9.35',
    QUANTY_3: '100',
    PRICE_3: '3.73',
};

function fixture(items: object[], login = 'test') {
    const data = new Builder().buildObject({ items: { $: { user: login }, item: items } });
    const get = jest.fn((_url: string) => of({ data }));
    const cacheSet = jest.fn();
    const enqueue = jest.fn();
    const parsers = {
        getHttp: () => ({ get }),
        getVault: () => ({ get: async () => ({ LOGIN: 'test', PASS: 'pass' }) }),
        getSuppliers: () => new Map([['platan', { id: 'supplier', deliveryTime: 3 }]]),
        getPiece: () => ({ id: 'piece' }),
        getCurrencies: () => new Map([['RUB', { id: 'rub' }]]),
        getCache: () => ({ get: async () => undefined, set: cacheSet }),
        getConfigService: () => ({ get: () => 5000 }),
        getStatService: () => ({ todayErrorCount: async () => 1 }),
        getLogger: () => ({ error: jest.fn() }),
        getQueue: () => ({ add: enqueue }),
    } as unknown as ParsersService;
    const findBySupplierCodes = jest.fn(async (_alias: string, codes: string[]) =>
        codes.filter((code) => code !== '99').map((code) => ({ code, alias: 'from-db', warehouses: [] })),
    );
    return {
        service: new PriceService(parsers, { findBySupplierCodes } as unknown as GoodService),
        get,
        cacheSet,
        enqueue,
        findBySupplierCodes,
    };
}

describe('Platan checkout offers', () => {
    it('requests distinct exact codes together and keeps per-code availability and dealer tiers', async () => {
        const { service, get, cacheSet, enqueue, findBySupplierCodes } = fixture([
            row,
            { ...row, NOM_N: '41', QUANTY: '0' },
            { ...row, NOM_N: '44', QUANTY: 'invalid' },
            { ...row, NOM_N: '45', QUANTY: '' },
            { ...row, NOM_N: '46', KRATNOST: 'invalid' },
            { ...row, NOM_N: '9999' },
        ]);
        const codes = ['42', '41', '43', '44', '45', '46', '99'];
        const result = await service.offers('platan', [...codes, '42', 'text']);
        expect(findBySupplierCodes).toHaveBeenCalledWith('platan', codes);
        expect(get).toHaveBeenCalledTimes(1);
        const url = new URL(get.mock.calls[0][0]);
        expect(url.origin + url.pathname).toBe('https://www.platan.ru/shop/export/price.xml');
        expect(url.searchParams.getAll('id')).toEqual(codes);
        expect(url.searchParams.get('sha1')).toBe(
            createHash('sha1')
                .update(['test', ...codes, 'pass'].join(';'))
                .digest('hex')
                .toUpperCase(),
        );
        expect(result['42']).toMatchObject({
            source: Source.Api,
            code: '42',
            warehouses: [
                {
                    quantity: 80,
                    multiple: 2,
                    prices: [
                        { min: 20, max: 99, value: 9.35, isOrdinary: false },
                        { min: 100, max: 0, value: 3.73, isOrdinary: false },
                    ],
                },
            ],
        });
        expect(result['42'].parameters).toContainEqual({ name: 'unit', stringValue: 'шт' });
        expect(result['41']).toMatchObject({ source: Source.Api, warehouses: [] });
        for (const code of ['43', '44', '45', '46'])
            expect(result[code]).toMatchObject({ source: Source.Db, alias: 'from-db' });
        expect(result['99']).toBeNull();
        expect(result['text']).toBeNull();
        expect(result).not.toHaveProperty('9999');
        expect(cacheSet).not.toHaveBeenCalled();
        expect(enqueue.mock.calls.map(([name]) => name)).toEqual(['apiRequestStats']);
    });

    it('accepts zero as unrestricted divisibility in dealer XML', async () => {
        const { service } = fixture([{ ...row, KRATNOST: '0.00' }]);
        const offer = (await service.offers('platan', ['42']))['42'];
        expect(offer.source).toBe(Source.Api);
        expect(offer.warehouses[0].multiple).toBe(1);
    });

    it('preserves fractional purchase and stock units', async () => {
        const { service } = fixture([{ ...row, EI_NAME: 'м', QUANTY: '344.40', KRATNOST: '0.2', MINSOSKL: '2.4' }]);
        const offer = (await service.offers('platan', ['42']))['42'];
        expect(offer.parameters).toContainEqual({ name: 'unit', stringValue: 'м' });
        expect(offer.warehouses[0]).toMatchObject({ quantity: 344.4, multiple: 0.2 });
        expect(offer.warehouses[0].prices[0]).toMatchObject({ min: 2.4, max: 19.99, value: 11 });
    });

    it('falls back when the supplier serves a public price for a signed request', async () => {
        const { service } = fixture([row], '');
        const result = await service.offers('platan', ['42', '99']);
        expect(result['42']).toMatchObject({ source: Source.Db, alias: 'from-db' });
        expect(result['99']).toBeNull();
    });
});
