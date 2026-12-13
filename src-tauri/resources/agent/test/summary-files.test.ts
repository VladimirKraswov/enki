import {it,expect} from 'vitest';
import {boundSummaryIndex} from '../src/policy/summary-files.ts';
it('bounds cumulative SDK indexes without editing history, decisions or recent evidence',()=>{
 const paths=Array.from({length:600},(_,i)=>`project/some/long/path/${i}.ts`);
 const fileOps={read:new Set(paths),edited:new Set(paths),written:new Set(paths)};
 const footer=`\n\n<read-files>\n${paths.join('\n')}\n</read-files>\n\n<modified-files>\n${paths.join('\n')}\n</modified-files>`;
 const p={previousSummary:'Не отправлять повторно.'+footer,fileOps};
 boundSummaryIndex(p);
 expect(p.previousSummary).toContain('Не отправлять повторно.');expect(p.previousSummary.length).toBeLessThan(150);
 expect(fileOps.edited.size).toBe(600);
 for(const index of Object.values(p.fileOps)){
  expect(index.has(paths[599])).toBe(true);expect([...index].join('\n').length).toBeLessThan(2200);
 }
 const embedded='Before'+footer+'\nAfter';p.previousSummary=embedded;boundSummaryIndex(p);expect(p.previousSummary).toBe(embedded);
});
