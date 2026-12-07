import { Agent } from 'node:https';
import { X509Certificate } from 'node:crypto';
import { IApiParsers } from '../../interfaces/IApiParsers';
import { PriceRequestDto } from '../../price/dtos/price.request.dto';
import { ElitanParser } from './elitan.parser';

describe('ElitanParser HTTPS', () => {
    const get = jest.fn();
    const credentials = { URL: 'https://www.elitan.ru/api', EMAIL: 'example', MAIL_HASH: 'test' };

    function parser(url: string) {
        const services = {
            getHttp: () => ({ get }),
            getVault: () => ({ get: async () => ({ ...credentials, URL: url }) }),
        } as unknown as IApiParsers;
        return new ElitanParser(Object.assign(new PriceRequestDto(), { search: 'SMBJ 10CA' }), services);
    }

    beforeEach(() => get.mockClear());

    it('sends the search using the official root with TLS verification enabled', async () => {
        await parser(credentials.URL).getResponse();
        expect(get).toHaveBeenCalledWith(
            credentials.URL,
            expect.objectContaining({
                httpsAgent: expect.any(Agent),
                maxRedirects: 0,
                proxy: false,
                headers: { Accept: 'application/json', Cookie: 'email_aut=example; mail_hash=test;' },
                params: { find: 'SMBJ10CA' },
            }),
        );
        const agent = get.mock.calls[0][1].httpsAgent as Agent;
        expect(agent.options.rejectUnauthorized).toBe(true);
        const roots = agent.options.ca as string[];
        expect(
            roots.some(
                (root) =>
                    new X509Certificate(root).fingerprint256 ===
                    'D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31',
            ),
        ).toBe(true);
    });

    it.each(['http://www.elitan.ru/api', 'https://another.example/api'])(
        'rejects %s before sending cookies',
        async (url) => {
            await expect(parser(url).getResponse()).rejects.toThrow('Elitan API URL');
            expect(get).not.toHaveBeenCalled();
        },
    );
});
