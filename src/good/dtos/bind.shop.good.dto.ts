import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

export const SHOP_GOOD_ALIAS = 'electronica';

export class BindShopGoodDto {
    @ApiProperty({ description: 'Pricing product ID (supplier/code hash)' })
    @IsString()
    @Matches(/^[a-f0-9]{32}$/)
    supplierGoodId: string;

    @ApiProperty({ description: 'Confirmed product code in the shop Firebird database', example: '496313' })
    @IsString()
    @Matches(/^[1-9][0-9]{0,9}$/)
    goodId: string;
}
