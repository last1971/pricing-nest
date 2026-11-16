import {
    CanActivate,
    ExecutionContext,
    Injectable,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';

@Injectable()
export class ShopGoodLinkGuard implements CanActivate {
    constructor(private readonly config: ConfigService) {}

    canActivate(context: ExecutionContext): boolean {
        const expected = this.config.get<string>('SHOP_GOOD_LINK_TOKEN');
        if (!expected?.trim()) throw new ServiceUnavailableException('Shop product linking is disabled');
        const supplied = context.switchToHttp().getRequest().headers['x-shop-good-link-token'];
        if (typeof supplied !== 'string' || !timingSafeEqual(this.digest(supplied), this.digest(expected))) {
            throw new UnauthorizedException();
        }
        return true;
    }

    private digest(value: string): Buffer {
        return createHash('sha256').update(value).digest();
    }
}
