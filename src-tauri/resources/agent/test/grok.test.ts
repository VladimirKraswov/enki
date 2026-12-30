import {afterEach,expect,it,vi} from 'vitest';
import {grokFetch} from '../src/sdk/grok-transport.ts';

afterEach(()=>vi.unstubAllEnvs());
it('only sends the relay credential to the paired Grok endpoint and refuses redirects',async()=>{
  const origin='https://hub.test:8443', base=origin+'/api/grok/v1';
  vi.stubEnv('ENKI_GROK_ORIGIN',origin);
  // The in-memory fetch fixture must not inherit a paired Desktop's TLS transport.
  vi.stubEnv('ENKI_GROK_CA',undefined);
  const perform=vi.fn(async()=>new Response('ok'));
  const send=grokFetch(perform,base);
  for(const uri of [base+'/other',base+'/responses?url=bad','https://other.test/api/grok/v1/models']) await expect(send(uri)).rejects.toThrow('Hub');
  expect(perform).not.toHaveBeenCalled();
  await send(base+'/usages');
  expect(perform).toHaveBeenCalledWith(base+'/usages',expect.objectContaining({redirect:'error'}));
  await expect(send(base+'/usages?url=other')).rejects.toThrow('Hub');
  await send(base+'/models');
  expect(perform).toHaveBeenCalledWith(base+'/models',expect.objectContaining({redirect:'error'}));
});
