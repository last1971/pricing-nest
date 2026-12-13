import { PlatanParser } from './platan.parser';
import { GoodDto } from '../../good/dtos/good.dto';
import { LIVE_API_TIMEOUT_DEFAULT } from './compel.live.parser';

export class PlatanOfferParser extends PlatanParser {
    getAlias(): string {
        return 'platan-offer';
    }
    getSupplier() {
        return this.parsers.getSuppliers().get('platan');
    }
    protected getMinSearchLength(): number {
        return 1;
    }
    protected getDefaultTimeout(): number {
        return parseInt(this.parsers.getConfigService().get('LIVE_API_TIMEOUT')) || LIVE_API_TIMEOUT_DEFAULT;
    }
    getResponse() {
        return this.dealerResponse(this.search.split(','));
    }
    async parseResponse(items: any[]): Promise<GoodDto[]> {
        return this.dealerGoods(items);
    }
    // PriceService already has the exact-code fallback. Checkout only fetches dealer prices,
    // so it must not replace the ordinary retail tiers stored by the search parser.
    async getFromDb(): Promise<GoodDto[]> {
        return [];
    }
    async saveToCache(): Promise<void> {}
}
