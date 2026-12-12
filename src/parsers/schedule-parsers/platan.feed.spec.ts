import { decode, encode } from 'iconv-lite';
import { parsePlatanFeed } from './platan.feed';

const header = [
    'номенклатурный номер', 'part number', 'название', 'группа', 'производитель', 'упаковка',
    'единица измерения', 'коэффициент', 'мин. заказ', 'неделимая упаковка', 'мин. со склада',
    'номер группы', 'дата прихода', 'количество в приходе', 'номинал', 'наличие на складе',
    'цена розничная', 'цена за упаковку', 'цена за 10 упаковок',
];
const product = [
    '00123', 'Лента', 'Лента "да";"нет"\r\nметровая', 'Расходники', 'Производитель', '24',
    'м', '1.000', '240.00', '0.00', '2.40', '101', '-', '-', '-', '340.40', '382.50', '350.00', '320.00',
];

function csv(...rows: string[][]): Buffer {
    const text = rows.map((row) => row.map((field) => '"' + field.replace(/"/g, '""') + '"').join(';') + ';').join('\r\n');
    return encode(text + '\r\n', 'windows-1251');
}

describe('parsePlatanFeed', () => {
    it('decodes the dealer CSV, keeps supplier codes and preserves fractions in the source unit', async () => {
        expect(await parsePlatanFeed(csv(header, product))).toEqual([{
            code: '00123', partNumber: 'Лента', name: product[2], group: 'Расходники', groupCode: '101',
            producer: 'Производитель', packQuantity: 24, unit: 'м', coefficient: 1, minOrder: 240,
            multiple: 1, minStock: 2.4, stock: 340.4, transit: 0, transitDate: '',
            retailPrice: 382.5, packPrice: 350, tenPackPrice: 320,
        }]);
    });

    it('keeps the original thousand-piece quote and expected quantity separate from stock', async () => {
        const row = [...product];
        row.splice(6, 2, 'тыс. шт', '0.001');
        row.splice(12, 4, '28.02.2027', '19000.00', '-', '0');
        row[16] = '2380,00';
        const [item] = await parsePlatanFeed(csv(header, row));
        expect(item).toMatchObject({ unit: 'тыс. шт', coefficient: 0.001, stock: 0, transit: 19000, transitDate: '28.02.2027', retailPrice: 2380 });
    });

    it('accepts literal unescaped quotes in the supplier export', async () => {
        const row = [...product];
        row[3] = 'группа "пираний"';
        const escaped = csv(header, row);
        const actual = decode(escaped, 'windows-1251').replace('группа ""пираний""', 'группа "пираний"');
        const [item] = await parsePlatanFeed(encode(actual, 'windows-1251'));
        expect(item.group).toBe('группа "пираний"');
        expect(item.unit).toBe('м');
    });

    it('rejects invalid or incomplete snapshots instead of treating malformed rows as missing goods', async () => {
        await expect(parsePlatanFeed(csv(header, product, product))).rejects.toThrow(/duplicate/);
        await expect(parsePlatanFeed(csv(header, product.slice(0, -1)))).rejects.toThrow(/width/);
        await expect(parsePlatanFeed(csv(header.map((h) => h === 'наличие на складе' ? 'кол-во' : h), product))).rejects.toThrow(/header/);
        await expect(parsePlatanFeed(csv(header))).rejects.toThrow(/Empty/);
        await expect(parsePlatanFeed(Buffer.from('<html>login required</html>'))).rejects.toThrow(/header/);
        const row = [...product];
        row[15] = '2шт';
        await expect(parsePlatanFeed(csv(header, row))).rejects.toThrow(/наличие на складе/);
        const badPrice = [...product];
        badPrice[16] = '-';
        await expect(parsePlatanFeed(csv(header, badPrice))).rejects.toThrow(/base price/);
    });
});
