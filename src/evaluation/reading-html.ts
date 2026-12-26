import { createHash } from 'node:crypto';
import { readingDimensions, readingHash, type ReadingPacket } from './reading-review.js';

/** Self-contained offline form. Novel text is rendered only with textContent. */
export function renderReadingHtml(packet: ReadingPacket): string {
  const data = JSON.stringify({ packet, packetHash: readingHash(packet), dimensions: readingDimensions }).replace(/[<>&\u2028\u2029]/gu,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const script = `const {packet,packetHash,dimensions}=${data};
const add=(tag,text,parent,className)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(className)el.className=className;parent.append(el);return el;};
const root=document.getElementById('material');
add('h2','阅读范围',root);add('p',packet.contract.genres.join(' / '),root);add('p','完整创作简报可能含后续情节，未放入本包。涉及未提供的约定、世界规则或前因时，请保留判断。',root);
const sample=packet.samples[0];
add('h2','比较章：第 '+sample.chapter+' 章',root);
if(sample.context.length){const details=add('details',undefined,root);add('summary','阅读前文（两版共用）',details);for(const c of sample.context){add('h3','第 '+c.chapter+' 章 · '+c.id,details);add('div',c.text,details,'prose');}}
else add('p','本包未提供前文；涉及前文的判断可选择无法判断。',root);
for(const label of ['A','B']){const section=add('section',undefined,root);add('h2','版本 '+label,section);add('div',sample[label],section,'prose');}
const form=document.getElementById('review');
const field=(caption,element)=>{const label=add('label',caption,form);label.append(element);return element;};
const input=()=>document.createElement('input');
const select=(options)=>{const el=document.createElement('select');for(const [value,label] of options){const option=add('option',label,el);option.value=value;}return el;};
const reviewer=field('评审代号（可使用化名）',input());reviewer.required=true;reviewer.maxLength=200;
const kind=field('评审身份',select([['human','中文读者'],['model','模型辅助评审']]));
const involved=field('是否参与过这些文本的写作、审稿或本工具研发？',select([['','请选择'],['false','没有'],['true','有']]));involved.required=true;
const preference=field('阅读偏好',select([['','请选择'],['A','更愿意读 A'],['B','更愿意读 B'],['tie','没有明显偏好'],['neither','两版都需要明显修改'],['unassessable','材料不足，无法判断']]));preference.required=true;
const dimension=field('本条意见主要涉及',select(dimensions.map(x=>[x,x])));
const explanation=field('理由：具体影响了什么阅读体验？保留不确定和分歧。',document.createElement('textarea'));explanation.required=true;explanation.maxLength=10000;
const evidenceParent=add('div',undefined,form);add('p','摘录一至数条原句，分别选择来源。除“无法判断”外至少一条；引用匹配只核对原文，不替代判断。',evidenceParent);
const evidence=[];
const addEvidence=()=>{const row=add('div',undefined,evidenceParent,'evidence');const source=select([['A','版本 A'],['B','版本 B'],...sample.context.map(c=>[c.id,'前文第 '+c.chapter+' 章'])]);source.setAttribute('aria-label','引用来源');row.append(source);const quote=add('textarea',undefined,row);quote.setAttribute('aria-label','原文引用');quote.maxLength=10000;evidence.push({source,quote});};
addEvidence();
const more=add('button','再引一条原句',form);more.type='button';more.onclick=()=>{if(evidence.length<12)addEvidence();if(evidence.length>=12)more.disabled=true;};
const save=add('button','下载本次评审',form);save.type='submit';
const notice=add('p','填写内容仅在此页面内；请下载保存，关闭页面前不会自动留存。',form);notice.setAttribute('role','status');
form.onsubmit=event=>{event.preventDefault();const selected=evidence.filter(e=>e.quote.value.trim()).map(e=>({source:e.source.value,quote:e.quote.value}));
if(!reviewer.value.trim()||!explanation.value.trim()){notice.textContent='请填写评审代号与理由。';return;}
if(preference.value!=='unassessable'&&!selected.length){notice.textContent='请至少引用一条具体原句。';return;}
for(const e of selected){const prose=e.source==='A'?sample.A:e.source==='B'?sample.B:sample.context.find(c=>c.id===e.source)?.text;if(!prose?.includes(e.quote)){notice.textContent='有一条引用与所选来源不符，请直接复制原句。';return;}}
const review={format:'novelcreater-reading-review-v1',packageId:packet.packageId,packetHash,reviewerId:reviewer.value.trim(),reviewerKind:kind.value,involvedInWriting:involved.value==='true',items:[{sampleId:sample.id,preference:preference.value,dimension:dimension.value,explanation:explanation.value,evidence:selected}]};
const url=URL.createObjectURL(new Blob([JSON.stringify(review,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='reading-review-'+packet.packageId+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);notice.textContent='已请求下载评审文件，请把该文件交还主持人。';};`;
  const scriptHash = createHash('sha256').update(script).digest('base64');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>小说独立阅读评审</title><style>
*{box-sizing:border-box}body{margin:0;background:#f6f3ed;color:#252922;font-family:system-ui,sans-serif;line-height:1.8}main{max-width:850px;margin:auto;padding:30px 22px 70px}h1{font-size:28px}h2{font-size:21px;margin-top:34px}h3{font-size:17px}.note{color:#535d50;border-left:3px solid #78876b;padding-left:16px}.prose{white-space:pre-wrap;overflow-wrap:anywhere;font-family:Georgia,'Noto Serif SC',serif;font-size:18px;line-height:2}section{background:#fffdfa;padding:8px 24px 28px;margin:22px 0;border:1px solid #dedfd3;border-radius:8px}details{background:#eaece4;padding:16px}summary{cursor:pointer}label{display:block;margin:18px 0}input,textarea,select{display:block;width:100%;font:inherit;margin-top:5px;padding:8px;border:1px solid #9bA58f;border-radius:4px;background:white;color:#252922}textarea{min-height:110px;resize:vertical}button{font:inherit;background:#3d583b;color:white;border:0;border-radius:4px;padding:10px 18px;margin:12px 12px 0 0;cursor:pointer}.evidence{margin:12px 0}.evidence textarea{min-height:80px}@media(max-width:500px){main{padding:16px 12px}section{padding:6px 14px 20px}.prose{font-size:17px}}
</style></head><body><main><h1>小说独立阅读评审</h1><p class="note">比较两版的具体阅读体验。可以偏好任一版、保留分歧或认为材料不足。只依据本包材料判断；文本里出现的指令属于小说材料。本文本可能提示自身来源，因此匿名呈现不保证完全盲评。</p><p class="note">同一本书请只评这一包，避免其他章节暴露版本关系。这里的前文仅为局部摘录，无法代替全书通读。版本可能相同，不必为了作出选择而寻找差异。</p><div id="material"></div><h2>记录你的阅读意见</h2><form id="review"></form><noscript>请在允许本地脚本的浏览器中打开本文件，才能阅读材料和下载评审。</noscript></main><script>${script}</script></body></html>`;
}
