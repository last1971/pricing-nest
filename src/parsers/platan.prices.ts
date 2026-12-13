import { PriceDto } from '../good/dtos/price.dto';

/** Supplier quotes are per unit, with discounts starting at the stated quantity. */
export function platanPriceTiers(
    quotes: [number, number][],
    minimum: number,
    currency: string,
    unit: string,
    isOrdinary = false,
): PriceDto[] {
    const tiers = new Map<number, number>();
    for (const [quantity, price] of quotes) {
        if (Number.isFinite(quantity) && quantity > 0 && Number.isFinite(price) && price > 0)
            tiers.set(Math.max(minimum, quantity), price);
    }
    const breaks = [...tiers.entries()].sort(([a], [b]) => a - b);
    const step = ['м', 'кг', 'фут'].includes(unit) ? 0.01 : 1;
    return breaks.map(([min, value], i) => ({
        min,
        max: i + 1 < breaks.length ? Number((breaks[i + 1][0] - step).toFixed(2)) : 0,
        value,
        currency,
        isOrdinary,
    }));
}
