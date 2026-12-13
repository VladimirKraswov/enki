import {expect,it} from 'vitest';
import {resultPath,resultPaths} from '../src/chat/resultPaths';
import type {MessagePart} from '../src/api/types';

it('links exact reported paths, successful session writes and generated images, not shell arguments or other sessions',()=>{
 const write={type:'tool',sessionID:'s',tool:'write',state:{status:'completed',input:{path:'папка/итог 1.zip'}}} as MessagePart;
 const image='/w/.enki/generated-images/12345678-1234-1234-1234-123456789012/image-01.png';
 const other={...write,state:{...write.state!,input:{path:'other.txt'}}};
 expect(resultPaths([write,{...other,sessionID:'b'},{...other,tool:'bash'},{...other,state:{...other.state,status:'error'}}],'s','/w','Результат: `/w/папка/итог 1.zip`\nПапка: `/w/выход/`',['file://'+image])).toEqual(['/w/папка/итог 1.zip','/w/выход',image]);
 expect(resultPaths([write],'s','/w','',[])).toEqual(['/w/папка/итог 1.zip']);
});
it('rejects schemes, network paths, traversal, controls and device paths',()=>{
 for(const value of ['https://example.org','file:///tmp/a','//host/share','../path','/w/../a','~/.config','\\\\host\\name','a\nb','a\u202eb','C:\\a'])expect(resultPath(value,'/w')).toBeUndefined();
 expect(resultPath('\\\\?\\Device\\x','C:\\Work')).toBeUndefined();
 expect(resultPath('folder/abc.txt','C:\\Work')).toBe('C:\\Work\\folder\\abc.txt');
});
