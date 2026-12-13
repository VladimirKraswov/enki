// Only bound the SDK's generated file index. Do not trim conversation text,
// change the cut point, or mutate persisted entries and their details.
type Index = {read:Set<string>; written:Set<string>; edited:Set<string>};
export function boundSummaryIndex(preparation:{fileOps:Index;previousSummary?:string}) {
  const old = preparation.previousSummary;
  // Split-turn compaction can reuse the previous summary verbatim. Do not
  // feed an old SDK footer back into a new summary with another footer.
  if (old) {
    const footer = /(?:\n\n<(read-files|modified-files)>\n[^<>]*\n<\/\1>){1,2}$/.exec(old);
    if (footer && footer.index > 0 && footer[0].length > 4096)
      preparation.previousSummary = old.slice(0,footer.index)+'\n\n[Длинный индекс файлов сокращён; полная история сохранена.]';
  }
  const bounded = (files:Set<string>, budget:number) => {
    const kept:string[]=[];
    for (const path of Array.from(files).reverse()) {
      if (path.length+1 > budget) continue;
      budget-=path.length+1; kept.push(path);
    }
    return new Set(kept.reverse());
  };
  const {read,written,edited} = preparation.fileOps;
  preparation.fileOps = {read:bounded(read,1600),written:bounded(written,2200),edited:bounded(edited,2200)};
}
