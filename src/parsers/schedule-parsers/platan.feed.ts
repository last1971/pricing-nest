import { decode } from 'iconv-lite';

export interface PlatanFeedItem {
    code: string;
    partNumber: string;
    name: string;
    producer: string;
    group: string;
    groupCode: string;
    unit: string;
    coefficient: number;
    packQuantity: number;
    minOrder: number;
    multiple: number;
    minStock: number;
    stock: number;
    transit: number;
    transitDate: string;
    retailPrice: number;
    packPrice: number;
    tenPackPrice: number;
}

const fields = {
    code: 'номенклатурный номер',
    partNumber: 'part number',
    name: 'название',
    producer: 'производитель',
    group: 'группа',
    groupCode: 'номер группы',
    unit: 'единица измерения',
    coefficient: 'коэффициент',
    packQuantity: 'упаковка',
    minOrder: 'мин. заказ',
    multiple: 'неделимая упаковка',
    minStock: 'мин. со склада',
    stock: 'наличие на складе',
    transit: 'количество в приходе',
    transitDate: 'дата прихода',
    retailPrice: 'цена розничная',
    packPrice: 'цена за упаковку',
    tenPackPrice: 'цена за 10 упаковок',
} as const;

function indexesFor(header: string[]): Map<string, number> {
    const labels = header.map((label) => label.trim().toLowerCase());
    const indexes = new Map(labels.map((label, index) => [label, index]));
    for (const label of Object.values(fields)) {
        if (!indexes.has(label) || labels.indexOf(label) !== labels.lastIndexOf(label)) {
            throw new Error(`Invalid Platan CSV header: ${label}`);
        }
    }
    return indexes;
}

function quantity(value: string, field: string, code: string): number {
    // The dealer export uses "-" for an empty stock, supply or price tier.
    if (value === '' || value === '-') return 0;
    const normalized = value.replace(',', '.');
    const parsed = Number(normalized);
    if (!/^\d+(?:\.\d+)?$/.test(normalized) || !Number.isFinite(parsed)) {
        throw new Error(`Invalid Platan CSV value in ${field}, code ${code}`);
    }
    return parsed;
}

// Platan quotes every field and ends each row with a semicolon. Some product and category
// names contain unescaped quotes. Only a quote at a field/row boundary is the closing quote.
function* dealerRows(text: string): Generator<string[]> {
    const field = /"((?:[^"]|"")*|[\s\S]*?)"(;(?=")|;?(?:\r\n|\n|\r)(?="|$)|;?$)/y;
    let row: string[] = [];
    while (field.lastIndex < text.length) {
        const offset = field.lastIndex;
        const match = field.exec(text);
        if (!match) throw new Error(`Invalid Platan CSV header or field at offset ${offset}`);
        row.push(match[1].replace(/""/g, '"').trim());
        if (match[2] !== ';' || field.lastIndex === text.length) {
            yield row;
            row = [];
        }
    }
}

export async function parsePlatanFeed(buffer: Buffer): Promise<PlatanFeedItem[]> {
    const items: PlatanFeedItem[] = [];
    const codes = new Set<string>();
    let indexes: Map<string, number>;
    let width: number;
    for (const row of dealerRows(decode(buffer, 'windows-1251'))) {
        if (!indexes) {
            indexes = indexesFor(row);
            width = row.length;
            continue;
        }
        if (row.length !== width) throw new Error(`Invalid Platan CSV width at record ${items.length + 2}`);
        const get = (field: keyof typeof fields): string => row[indexes.get(fields[field])].trim();
        const code = get('code');
        if (!/^\d+$/.test(code) || codes.has(code)) throw new Error(`Invalid or duplicate Platan CSV code: ${code}`);
        const name = get('name');
        if (!name) throw new Error(`Missing Platan product name, code ${code}`);
        const number = (field: keyof typeof fields): number => quantity(get(field), fields[field], code);
        const date = get('transitDate');
        const item: PlatanFeedItem = {
            code,
            name,
            partNumber: get('partNumber'),
            producer: get('producer'),
            group: get('group'),
            groupCode: get('groupCode'),
            unit: get('unit'),
            coefficient: number('coefficient'),
            packQuantity: number('packQuantity'),
            minOrder: number('minOrder'),
            multiple: number('multiple') || 1,
            minStock: number('minStock'),
            stock: number('stock'),
            transit: number('transit'),
            transitDate: date === '-' ? '' : date,
            retailPrice: number('retailPrice'),
            packPrice: number('packPrice'),
            tenPackPrice: number('tenPackPrice'),
        };
        if (item.coefficient <= 0 || item.packQuantity <= 0 || item.minStock <= 0 || item.retailPrice <= 0) {
            throw new Error(`Invalid Platan CSV unit, pack or base price, code ${code}`);
        }
        if (!(item.stock || item.transit)) throw new Error('Platan availability feed contains an empty offer: ' + code);
        items.push(item);
        codes.add(code);
    }
    if (!items.length) throw new Error('Empty Platan CSV');
    return items;
}
