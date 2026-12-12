import { of } from 'rxjs';
import { PlatanFeedItem } from './platan.feed';
import { PlatanCatalogParser, platanCatalogGood } from './platan.catalog.parser';

const diode: PlatanFeedItem = {
    code: '455885495', name: '1N4007, диод', partNumber: '1N4007', producer: 'TRR', unit: 'шт', group: 'диоды',
    groupCode: '401', coefficient: 1, packQuantity: 200, minOrder: 2000, multiple: 1, minStock: 200,
    stock: 3800, transit: 800, transitDate: '15.12.2026', retailPrice: 2.55, packPrice: 1.22, tenPackPrice: 0.72,
};
const timestamp = new Date('2026-12-12T10:00:00Z');
const map = (change: Partial<PlatanFeedItem>) => platanCatalogGood({ ...diode, ...change }, 'supplier', 'rub', 10, timestamp);

describe('Platan dealer offers', () => {
    it('keeps only applicable dealer tiers and separates incoming stock', () => {
        const [stock, transit] = map({}).warehouses;
        expect(stock).toMatchObject({ name: 'CENTER', quantity: 3800, deliveryTime: 10 });
        expect(stock.prices).toEqual([
            { min: 200, max: 1999, value: 1.22, isOrdinary: false, currency: 'rub' },
            { min: 2000, max: 0, value: 0.72, isOrdinary: false, currency: 'rub' },
        ]);
        expect(transit).toMatchObject({ name: 'TRANSIT', quantity: 800, deliveryTime: 13 });
    });
    it('normalizes prices per thousand without multiplying the number of pieces', () => {
        const good = map({ stock: 19000, transit: 0, unit: 'тыс. шт', coefficient: 0.001, packPrice: 1572.5 });
        expect(good.warehouses).toHaveLength(1);
        expect(good.warehouses[0]).toMatchObject({ quantity: 19000 });
        expect(good.warehouses[0].prices[0].value).toBe(1.5725);
        expect(good.parameters).toContainEqual({ name: 'unit', stringValue: 'шт' });
    });
    it('does not advertise a product in stock when only inbound stock is listed', () => {
        expect(map({ stock: 0 }).warehouses.map(w => w.name)).toEqual(['TRANSIT']);
    });
    it('retains existing offers when a login page is returned instead of a snapshot', async () => {
        const goods = { upsertCatalogBatch: jest.fn(), clearMissingCatalogStock: jest.fn() };
        const log = { log: jest.fn(), error: jest.fn() };
        const scheduler = {
            getLog: () => log, getVault: () => ({ get: async () => ({ LOGIN: 'test', PASS: 'test' }) }),
            getSuppliers: () => ({ alias: async () => ({ id: 's' }) }), getCurrencies: () => ({ alfa3: async () => ({ id: 'r' }) }),
            getUnitService: () => ({ name: async () => null }), getQueue: () => ({ add: jest.fn() }),
            getHttp: () => ({ post: () => of({ data: Buffer.from('<html>'), headers: { 'content-type': 'text/html' } }) }),
            getGoods: () => goods,
        };
        await new PlatanCatalogParser(scheduler as any).execute();
        expect(goods.upsertCatalogBatch).not.toHaveBeenCalled();
        expect(goods.clearMissingCatalogStock).not.toHaveBeenCalled();
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('non-CSV'));
    });
});
