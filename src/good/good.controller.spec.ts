import { Test, TestingModule } from '@nestjs/testing';
import { GoodController } from './good.controller';
import { SetGoodIdDto } from './dtos/set.good.id.dto';
import { GetRawResponseDto } from './dtos/get-raw-response.dto';
import { GoodService } from './good.service';
import { GoodDto } from './dtos/good.dto';
import { ConfigService } from '@nestjs/config';

describe('GoodController', () => {
    let controller: GoodController;
    const setGood = jest.fn();
    const findByIds = jest.fn();
    const findBySupplierAlias = jest.fn();

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            controllers: [GoodController],
            providers: [
                { provide: ConfigService, useValue: { get: () => undefined } },
                {
                    provide: GoodService,
                    useValue: { setGood, findByIds, findBySupplierAlias },
                },
            ],
        }).compile();

        controller = module.get<GoodController>(GoodController);
    });

    it('should be defined', () => {
        expect(controller).toBeDefined();
    });

    it('bySupplier передаёт alias, skip, limit (не больше 2000) и inStock', async () => {
        findBySupplierAlias.mockResolvedValue([]);
        await controller.bySupplier('compel', 10, 5000, false);
        expect(findBySupplierAlias).toHaveBeenCalledWith('compel', 10, 2000, false);
    });

    it('setGood ', async () => {
        await controller.setGoodId(new SetGoodIdDto());
        expect(setGood.mock.calls).toHaveLength(1);
    });

    it('getRawResponse should call findByIds with correct ids', async () => {
        const dto = new GetRawResponseDto();
        dto.ids = ['id1', 'id2'];
        const mockGoods: GoodDto[] = [
            {
                id: 'id1',
                code: 'code1',
                alias: 'alias1',
                supplier: 'supplier1',
                warehouses: [],
                updatedAt: new Date(),
            } as GoodDto,
            {
                id: 'id2',
                code: 'code2',
                alias: 'alias2',
                supplier: 'supplier2',
                warehouses: [],
                updatedAt: new Date(),
            } as GoodDto,
        ];
        findByIds.mockResolvedValue(mockGoods);

        const result = await controller.getRawResponse(dto);

        expect(findByIds).toHaveBeenCalledWith(dto.ids);
        expect(result).toEqual(mockGoods);
    });
});
