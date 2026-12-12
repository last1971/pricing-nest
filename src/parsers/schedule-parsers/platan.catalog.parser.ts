import { firstValueFrom } from 'rxjs';
import { DateTime } from 'luxon';
import { ScheduleParser } from './schedule.parser';
import { parsePlatanFeed, PlatanFeedItem } from './platan.feed';
import { GoodDto } from '../../good/dtos/good.dto';
import { PriceDto } from '../../good/dtos/price.dto';
import { WarehouseDto } from '../../good/dtos/warehouse.dto';

const dealerPriceUrl = 'https://www.platan.ru/shop/price.csv';
const supplierZone = 'Europe/Moscow';

function priceTiers(item: PlatanFeedItem, minimum: number, currency: string): PriceDto[] {
    const tiers = new Map<number, number>();
    for (const [quantity, price] of [
        [1, item.retailPrice], [item.packQuantity, item.packPrice], [10 * item.packQuantity, item.tenPackPrice],
    ]) {
        if (price > 0) tiers.set(Math.max(minimum, quantity), Number((price * item.coefficient).toFixed(8)));
    }
    const breaks = [...tiers.entries()];
    const precision = item.unit === 'м' || item.unit === 'кг' || item.unit === 'фут' ? 0.01 : 1;
    return breaks.map(([min, value], i) => ({
        min, max: i + 1 < breaks.length ? Number((breaks[i + 1][0] - precision).toFixed(2)) : 0,
        value, currency, isOrdinary: false,
    }));
}

export function platanCatalogGood(
    row: PlatanFeedItem, supplier: string, currency: string, deliveryDays: number, timestamp: Date,
): GoodDto {
    const warehouses: WarehouseDto[] = [];
    const unit = row.unit === 'тыс. шт' ? 'шт' : row.unit;
    const warehouse = (name: string, quantity: number, minimum: number, days: number, location: string) => ({
        name, quantity, multiple: row.multiple, deliveryTime: days, prices: priceTiers(row, minimum, currency),
        options: { location_id: location, ...(name === 'TRANSIT' ? { arrivalDate: row.transitDate } : {}) },
    });
    if (row.stock > 0) warehouses.push(warehouse('CENTER', row.stock, row.minStock, deliveryDays, 'Одинцово'));
    if (row.transit > 0) {
        const today = DateTime.fromJSDate(timestamp, { zone: supplierZone }).startOf('day');
        const arrival = DateTime.fromFormat(row.transitDate, 'dd.MM.yyyy', { zone: supplierZone });
        if (!arrival.isValid) throw new Error('Platan feed has an invalid arrival date for ' + row.code);
        const days = Math.max(0, Math.round(arrival.diff(today, 'days').days));
        warehouses.push(warehouse('TRANSIT', row.transit, row.minStock, deliveryDays + days, 'Транзит'));
    }
    return new GoodDto({
        supplier, code: row.code, alias: row.name, warehouses, updatedAt: timestamp,
        parameters: [
            { name: 'name', stringValue: row.name }, { name: 'producer', stringValue: row.producer },
            { name: 'partNumber', stringValue: row.partNumber }, { name: 'group', stringValue: row.group },
            { name: 'groupCode', stringValue: row.groupCode }, { name: 'unit', stringValue: unit },
            { name: 'packageQuantity', numericValue: row.packQuantity }, { name: 'minimumOrder', numericValue: row.minOrder },
        ],
    });
}

export class PlatanCatalogParser extends ScheduleParser {
    protected supplierAlias = 'platan';
    protected currencyAlfa3 = 'RUB';
    private static running = false;

    async execute(): Promise<void> {
        if (PlatanCatalogParser.running) return;
        PlatanCatalogParser.running = true;
        try {
            await super.execute();
        } finally {
            PlatanCatalogParser.running = false;
        }
    }

    protected async parse(): Promise<void> {
        const { LOGIN, PASS } = await this.schedule.getVault().get(this.supplierAlias);
        if (!LOGIN || !PASS) throw new Error('Platan dealer credentials are missing');
        const response = await firstValueFrom(this.schedule.getHttp().post<ArrayBuffer>(dealerPriceUrl,
            new URLSearchParams({ login: String(LOGIN), pass: String(PASS) }).toString(), {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept-Encoding': 'identity' }, responseType: 'arraybuffer',
                maxRedirects: 0, timeout: 90000, maxContentLength: 64 * 1024 * 1024,
            }));
        if (!String(response.headers['content-type']).toLowerCase().includes('text/csv')) {
            throw new Error('Platan dealer endpoint returned a non-CSV response');
        }
        const file = Buffer.from(response.data);
        const length = response.headers['content-length'];
        if (!response.headers['content-encoding'] && length != null && Number(length) !== file.length) {
            throw new Error('Incomplete Platan CSV download');
        }
        const rows = await parsePlatanFeed(file);
        // price.csv has no end-of-file count. Quarantine an abnormal drop before writing any rows.
        const previous = await this.schedule.getGoods().activeCatalogSize(this.supplier.id);
        const minimum = Math.ceil(0.8 * (previous || 16911));
        if (rows.length < minimum) {
            throw new Error('Platan feed unexpectedly small: ' + rows.length + ' codes, expected at least ' + minimum);
        }
        const at = new Date(this.startTime);
        const goods = rows.map(row => platanCatalogGood(row, this.supplier.id, this.currency.id, this.supplier.deliveryTime, at));
        for (let offset = 0; offset < goods.length; offset += 500) {
            await this.schedule.getGoods().upsertCatalogBatch(goods.slice(offset, offset + 500), at);
        }
        this.schedule.getLog().log('Platan dealer feed: ' + rows.length + ' codes, ' +
            rows.filter(r => r.stock > 0).length + ' with stock, ' + rows.filter(r => r.transit > 0).length + ' inbound');
    }

    protected async finish(): Promise<void> {
        const cleared = await this.schedule.getGoods().clearMissingCatalogStock(this.supplier.id, new Date(this.startTime));
        this.schedule.getLog().log('Finish platan parse: cleared ' + cleared + ' discontinued offers');
    }
}
