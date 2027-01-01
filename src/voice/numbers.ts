const ones='ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ');
const tens='ноль десять двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'.split(' ');
const hundreds='ноль сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот'.split(' ');
const scales=[[],['тысяча','тысячи','тысяч'],['миллион','миллиона','миллионов'],['миллиард','миллиарда','миллиардов']];
export function form(n:number){return !Number.isInteger(n)?1:n%100>=11&&n%100<=14?2:n%10===1?0:n%10>=2&&n%10<=4?1:2;}
function integer(value:string,female=false):string {
  if(value==='0')return ones[0];
  if(value.length>12||value.startsWith('0'))return [...value].map(x=>ones[Number(x)]).join(' ');
  const words:string[]=[];
  for(let i=0;value;i++){
    const n=Number(value.slice(-3));value=value.slice(0,-3);if(!n)continue;
    const chunk=[];if(n>=100)chunk.push(hundreds[Math.floor(n/100)]);
    let rest=n%100;if(rest>=20){chunk.push(tens[Math.floor(rest/10)]);rest%=10;}
    if(rest)chunk.push((i===1 || i===0&&female)&&rest<3?['','одна','две'][rest]:ones[rest]);
    if(i)chunk.push(scales[i][form(n)]);words.unshift(...chunk);
  }
  return words.join(' ');
}
export function spokenNumbers(s:string){
  return s.replace(/(\d)[\u00a0\u202f](?=\d{3}(?!\d))/g,'$1')
    .replace(/(\d)[–—-](?=\d)/g,'$1 — ')
    .replace(/[−-]?\d+(?:[.,]\d+)*/g,(raw:string,pos:number)=>{
      const sign=/^[−-]/.test(raw)?'минус ':'';
      const parts=raw.replace(/^[−-]/,'').split(/[.,]/);
      if(parts.length===1)return ' '+sign+integer(parts[0],/^\s*миллисекунд/.test(s.slice(pos+raw.length)))+' ';
      const [whole,frac]=parts;
      if(parts.length>2||frac.length>3)return ' '+sign+parts.map(p=>integer(p)).join(' точка ')+' ';
      const suffix=['','десят','сот','тысячн'][frac.length];
      return ` ${sign}${integer(whole,true)} ${form(Number(whole))===0?'целая':'целых'} ${integer(String(Number(frac)),true)} ${suffix}${form(Number(frac))===0?'ая':'ых'} `;
    }).replace(/\s+([.,:;!?])/g,'$1').replace(/\s+/g,' ').trim();
}
