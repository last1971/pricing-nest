import { Builder } from 'xml2js';
import { AxiosError } from 'axios';
import { defer, Observable, of, throwError, timer, mergeMap } from 'rxjs';
import { IApiParsers } from '../../interfaces/IApiParsers';
import { MAIL_ERROR_MESSAGE } from '../../mail/mail.constants';
import { PlatanParser } from './platan.parser';

const reset = new AxiosError(
    'Client network socket disconnected before secure TLS connection was established',
    'ECONNRESET',
);
const item = { NOM_N: '42', NAME: 'JRB2W4R7M05001000120000B', EI_NAME: 'шт', QUANTY: '0', PRIHOD: '' };
const reply = (items: (typeof item)[]) => of({ data: JSON.stringify({ items }) });
const failed = (error: Error) => throwError(() => error);

function fixture(...answers: Observable<unknown>[]) {
    const calls: string[] = [];
    const enqueue = jest.fn();
    const cacheSet = jest.fn();
    const todayErrorCount = jest.fn().mockResolvedValue(1);
    const get = (url: string) =>
        defer(() => {
            calls.push(new URL(url).searchParams.has('id') ? 'wholesale' : 'retail');
            const answer = answers.shift();
            if (!answer) throw new Error('Unexpected request');
            return answer;
        });
    const services = {
        getHttp: () => ({ get }),
        getVault: () => ({ get: async () => ({ URL: 'https://platan.example/api', LOGIN: 'test', PASS: 'test' }) }),
        getSuppliers: () => new Map([['platan', { id: 'supplier' }]]),
        getPiece: () => ({ id: 'piece' }),
        getGoodService: () => ({ find: async () => [{ code: 'from-db' }] }),
        getCache: () => ({ get: async () => undefined, set: cacheSet }),
        getConfigService: () => ({ get: () => 600000 }),
        getStatService: () => ({ todayErrorCount }),
        getLogger: () => ({ error: jest.fn(), warn: jest.fn() }),
        getQueue: () => ({ add: enqueue }),
    } as unknown as IApiParsers;
    const parser = new PlatanParser({ search: item.NAME, withCache: false, dbOnly: false }, services);
    async function parse() {
        const result = parser.parse();
        await jest.runAllTimersAsync();
        return result;
    }
    return { parse, calls, enqueue, cacheSet, todayErrorCount };
}

describe('PlatanParser network failures', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    it.each(['retail', 'wholesale'])('retries only the failed %s request', async (stage) => {
        const retail = reply([item]);
        const wholesale = of({ data: new Builder().buildObject({ items: { $: { user: 'test' }, item } }) });
        const test =
            stage === 'retail' ? fixture(failed(reset), retail, wholesale) : fixture(retail, failed(reset), wholesale);
        expect(await test.parse()).toMatchObject([{ code: item.NOM_N }]);
        expect(test.calls).toEqual(
            stage === 'retail' ? ['retail', 'retail', 'wholesale'] : ['retail', 'wholesale', 'wholesale'],
        );
        expect(test.enqueue).not.toHaveBeenCalledWith(MAIL_ERROR_MESSAGE, expect.anything());
    });

    it('falls back to the database and reports one error when both attempts fail', async () => {
        const test = fixture(failed(reset), failed(reset));
        expect(await test.parse()).toEqual([{ code: 'from-db' }]);
        expect(test.calls).toEqual(['retail', 'retail']);
        expect(test.cacheSet).toHaveBeenCalledWith('error : platan', expect.anything(), 600000);
        expect(test.enqueue.mock.calls.filter(([name]) => name === MAIL_ERROR_MESSAGE)).toHaveLength(1);
    });

    it.each([
        Object.assign(new AxiosError('HTTP 503', 'ERR_BAD_RESPONSE'), { response: { status: 503, data: '' } }),
        new AxiosError('certificate has expired', 'CERT_HAS_EXPIRED'),
    ])('does not retry $code', async (error) => {
        const test = fixture(failed(error));
        expect(await test.parse()).toEqual([{ code: 'from-db' }]);
        expect(test.calls).toEqual(['retail']);
    });

    it('skips wholesale when the retail search is empty', async () => {
        const test = fixture(reply([]));
        expect(await test.parse()).toEqual([]);
        expect(test.calls).toEqual(['retail']);
    });

    it('does not retry a reset arriving after the overall search timeout', async () => {
        const test = fixture(timer(121000).pipe(mergeMap(() => failed(reset))));
        test.todayErrorCount.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(1), 2000)));
        expect(await test.parse()).toEqual([{ code: 'from-db' }]);
        expect(test.calls).toEqual(['retail']);
        expect(test.todayErrorCount).toHaveBeenCalledTimes(1);
        expect(test.enqueue.mock.calls.filter(([name]) => name === MAIL_ERROR_MESSAGE)).toHaveLength(1);
    });
});
