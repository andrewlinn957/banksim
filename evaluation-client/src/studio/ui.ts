import { anthropicCapabilities, anthropicRequestSettings, anthropicTool } from '../anthropic-settings.js';
import { buildPlayerTools } from '../tools.js';
import { tokenBudgetMessage, providerOutputTokenLimit } from '../token-budget.js';
import { DEFAULT_OPENING_BRIEFING_TEMPLATE, PLAYER_PROTOCOL_INSTRUCTIONS } from '../protocol.js';

export const studioHtml = (sessionToken: string, basePath = '', localServerUrl = ''): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>BankSim Eval Studio</title>
<style>.run-summary{padding:16px;background:#f7f9f7;border:1px solid var(--line);margin-bottom:18px}.run-summary>div{display:flex;align-items:center;gap:10px}.run-summary p{margin:8px 0 0;font-size:12px}.progress-chart{background:#fff;border:1px solid var(--line);padding:16px 18px;margin-bottom:18px}.chart-heading{display:flex;justify-content:space-between;gap:12px;font-size:13px}.chart-heading span{font-size:11px;color:var(--muted)}.progress-chart svg{display:block;width:100%;height:auto;margin-top:8px}.chart-legend{display:flex;gap:16px;flex-wrap:wrap;font-size:11px;color:var(--muted)}.chart-legend span{display:flex;align-items:center;gap:6px}.chart-legend i{width:9px;height:9px;border-radius:50%;display:inline-block}.chart-empty{padding:26px 18px;margin-bottom:18px;border:1px dashed #cbd5cf;background:#fafbfa;color:var(--muted);font-size:12px}.candidate-live-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:12px}.result.candidate-live{padding:16px;margin:0;border:1px solid var(--line);background:#fff}.candidate-live-heading{display:flex;justify-content:space-between;align-items:start;gap:12px}.candidate-live-heading small{display:block;color:var(--muted);font-size:11px;margin-top:4px}.candidate-phase{font-size:12px;color:#42544c;margin:14px 0 9px}.progress-track{height:8px;background:#edf1ee;border-radius:8px;overflow:hidden}.progress-track span{display:block;height:100%;background:var(--green,#176b52);transition:width .3s ease}.progress-caption{display:flex;justify-content:space-between;color:var(--muted);font-size:11px;margin-top:5px;font-variant-numeric:tabular-nums}.telemetry-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:14px 0 8px}.telemetry-metrics span{padding:9px;background:#f7f9f7;color:var(--muted);font-size:11px}.telemetry-metrics strong{display:block;color:var(--ink);font-size:13px;font-variant-numeric:tabular-nums}.candidate-live>small{color:var(--muted)}.result-end{font-size:12px}.run-limits{margin-top:18px}@media(max-width:560px){.progress-chart{padding:12px}.telemetry-metrics{gap:6px}.candidate-live-grid{grid-template-columns:1fr}}
:root{color-scheme:light;--ink:#182b32;--muted:#61717a;--line:#d5dddf;--paper:#f3f5f4;--blue:#145d63;--pale:#e9f1ef}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.5 system-ui,-apple-system,sans-serif}button,input,textarea,select{font:inherit}button,a,input,select,textarea,summary{outline-offset:3px}button:focus-visible,a:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--blue)}[hidden],.hidden{display:none!important}header{background:#fff;border-bottom:1px solid var(--line)}.header-inner{max-width:1160px;margin:auto;padding:20px 28px 0;display:flex;align-items:center;justify-content:space-between;gap:24px}h1{font-size:18px;margin:0;font-weight:700;letter-spacing:-.5px}h1 span{font-weight:400;color:var(--muted);border-left:1px solid var(--line);padding-left:12px;margin-left:12px;letter-spacing:0}.tabs{display:flex;gap:24px}.tab{border:0;border-bottom:3px solid transparent;background:none;padding:14px 0;color:var(--muted);font-weight:600;cursor:pointer}.tab[aria-selected=true]{border-color:var(--blue);color:var(--blue)}.workspace{max-width:1160px;margin:28px auto;padding:0 28px 32px}.editor-grid{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(320px,1fr);gap:20px;align-items:start}.panel{background:#fff;border:1px solid var(--line);padding:24px;min-width:0}.editor-settings{display:grid;gap:20px;min-width:0}.check-field{display:flex;align-items:flex-start;gap:9px;font-weight:600;margin:12px 0 6px}.check-field input{width:auto;margin:3px 0 0;accent-color:var(--blue)}.check-help{margin:0 0 16px 24px}.chart-options{display:flex;align-items:end;gap:16px;flex-wrap:wrap;margin-bottom:14px}.chart-options label{min-width:180px;max-width:320px;margin:0}.aggregate-panel{margin:20px 0}.aggregate-panel h3{font-size:15px;margin:0 0 12px}.aggregate-panel th,.aggregate-panel td{padding:9px 12px}.chart-disclaimer{margin:8px 0 0}.trial-bar{border-top:1px solid var(--line);padding-top:14px;margin-top:18px}.prompt-step{border-top:1px solid var(--line);padding-top:18px;margin-top:18px}.prompt-step h3,.message-preview h3{font-size:13px;margin:0 0 10px}.message-role{font-size:11px;font-weight:400;color:var(--muted);margin-left:8px}.panel .prompt-intro{margin:-12px 0 0}.message-preview pre{margin:0 0 18px}.prompt-step>p{margin:0 0 10px}.prompt-step textarea{margin-bottom:0}.panel h2{font-size:16px;margin:0 0 20px;font-weight:650}.row{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}label,.field-label{display:grid;gap:6px;font-size:12px;font-weight:650;margin:0 0 16px}input,textarea,select{width:100%;border:1px solid #b9c7cb;border-radius:3px;padding:9px 10px;font-weight:400;color:var(--ink);background:white;min-width:0}textarea{min-height:90px;resize:vertical}#prompt{min-height:148px}#system-instruction,#briefing-template,#tool-overrides{font:12px/1.6 ui-monospace,monospace}.objective{display:flex;gap:8px;margin-bottom:10px}.objective input{flex:1;min-width:0}.button{background:var(--blue);color:white;border:1px solid transparent;padding:9px 14px;border-radius:3px;font-weight:600;cursor:pointer}.button.secondary{color:var(--ink);background:#fff;border-color:var(--line)}.button.secondary:hover{background:var(--pale)}.button.danger{background:#9b3434}.button:disabled{opacity:.5;cursor:default}.button.compact{font-size:12px;padding:6px 10px}.button.icon{width:38px;padding:6px;font-size:20px}.toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.muted{color:var(--muted);font-size:12px}.helper{margin:-9px 0 16px}.disclosure{border-top:1px solid var(--line);margin-top:22px;padding-top:16px}.disclosure summary{font-weight:600;cursor:pointer;font-size:13px}.disclosure[open] summary{margin-bottom:20px}.disclosure .disclosure{margin-top:10px}.candidate{border-top:1px solid var(--line);padding:16px 0}.candidate:first-child{border-top:0;padding-top:0}.candidate-heading{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}.candidate h3{font-size:13px;margin:0}.candidate-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}.candidate .disclosure{margin:2px 0 0;padding-top:10px;border-top:0}.candidate .model-status{display:block;margin-top:8px}.run-bar{margin-top:20px;padding:16px 20px;background:#fff;border:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:20px;position:sticky;bottom:0;z-index:1}.status-line{margin:12px 0 0;min-height:18px;font-size:13px;color:var(--muted)}.history-heading{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:22px}.history-heading h2{font-size:20px;margin:0}.history-heading p{margin:4px 0 0}.history-controls{display:flex;align-items:end;gap:12px}.history-controls label{margin:0}.history-controls input{width:230px}.table-scroll{overflow:auto;border:1px solid var(--line);background:#fff}table{border-collapse:collapse;width:100%;text-align:left;white-space:nowrap}th{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:650;background:#fafbf9}th,td{padding:13px 16px;border-bottom:1px solid var(--line)}tbody tr:last-child td{border-bottom:0}.numeric{text-align:right;font-variant-numeric:tabular-nums}.run-link{padding:0;border:0;background:none;color:var(--blue);font-weight:650;text-align:left;cursor:pointer}.run-link:hover{text-decoration:underline}td small{display:block;color:var(--muted);font-size:11px}.status{display:inline-block;padding:2px 7px;background:var(--pale);border:1px solid #d8e5df;border-radius:3px;font-size:11px;color:var(--ink)}.status[data-status=failed],.status[data-status=partial]{background:#fff0df;border-color:#eed8ba}.status[data-status=running]{background:#e7f0fa;border-color:#c8ddeb}.empty{padding:36px 20px;text-align:center;color:var(--muted)}.history-note{margin:10px 0 22px}.saved{display:flex;gap:8px;flex-wrap:wrap}.saved button{background:#fff;border:1px solid var(--line);padding:8px 12px;color:var(--ink);cursor:pointer}.saved button.active{background:var(--pale);border-color:var(--blue)}#run-inspector{margin-top:24px;scroll-margin-top:20px}.inspector-heading{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}.inspector-heading h2{margin:0}.result{border-top:1px solid var(--line);padding:18px 0}.result:last-child{padding-bottom:0}.result p{font-size:13px}.result .disclosure{margin:12px 0 0;padding-top:0;border:0}.result .disclosure[open] summary{margin-bottom:12px}.results>p:first-child{font-size:17px}.results>p:nth-child(2){font-size:12px;color:var(--muted);line-height:1.9}.error{color:#9b3434}a{color:var(--blue)}dialog{width:min(900px,calc(100% - 24px));max-height:85vh;border:1px solid var(--line);border-radius:4px;padding:24px}dialog::backdrop{background:#17222c99}dialog h2{font-size:19px;margin-top:0}pre{overflow:auto;background:#f3f5f4;padding:16px;border:1px solid var(--line);font:12px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}.dialog-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}@media(max-width:900px){.editor-grid{grid-template-columns:1fr}.history-heading{align-items:start;flex-direction:column}.history-controls{width:100%}.history-controls label:first-child{flex:1}.history-controls input{width:100%}}@media(max-width:560px){.header-inner{padding:16px 18px 0;align-items:start;gap:8px;flex-direction:column}.tabs{gap:28px}.workspace{padding:0 14px 24px;margin-top:18px}.panel{padding:18px}.row,.candidate-grid{grid-template-columns:1fr}.run-bar{padding:12px;gap:12px}.run-bar .muted{display:none}.history-controls{align-items:stretch;flex-direction:column}.button{min-height:40px}th,td{padding:12px}.objective input{font-size:13px}}
</style></head><body>
<header><div class="header-inner"><h1>BankSim <span>Eval Studio</span></h1><nav class="tabs" role="tablist" aria-label="Studio workspace"><button id="tab-editor" class="tab" role="tab" aria-selected="true" aria-controls="editor-panel" tabindex="0">New Eval</button><button id="tab-history" class="tab" role="tab" aria-selected="false" aria-controls="history-panel" tabindex="-1">Historical runs</button></nav></div></header>
<main class="workspace"><section id="editor-panel" role="tabpanel" aria-labelledby="tab-editor"><div class="editor-grid">
<section class="panel task-panel">
<h2>Prompt construction</h2><p class="muted prompt-intro">Initial messages, in the order sent to every model.</p>
<section class="prompt-step" aria-labelledby="system-heading">
  <h3 id="system-heading">1. System instruction <span class="message-role">System message</span></h3>
  <p class="muted" id="system-help">Defines the model’s role, rules and permitted behaviour.</p>
  <textarea id="system-instruction" aria-labelledby="system-heading" aria-describedby="system-help" rows="7"></textarea>
</section>
<section class="prompt-step" aria-labelledby="briefing-heading">
  <h3 id="briefing-heading">2. Opening briefing template <span class="message-role">User message</span></h3>
  <p class="muted" id="briefing-help">BankSim replaces <code>{{briefing}}</code> with the opening bank information and run status.</p>
  <textarea id="briefing-template" aria-labelledby="briefing-heading" aria-describedby="briefing-help" rows="4"></textarea>
</section>
<section class="prompt-step" aria-labelledby="task-heading">
  <h3 id="task-heading">3. Task and objectives <span class="message-role">User message</span></h3>
  <label>Task instruction<textarea id="prompt" placeholder="Describe the situation and what the model should do…"></textarea></label>
  <span class="field-label">Objectives</span><p class="muted helper">Appended to the task instruction as a numbered list.</p>
  <div id="objectives"></div><button class="button secondary compact" id="add-objective">+ Add objective</button>
</section>
<section class="prompt-step" aria-labelledby="capabilities-heading">
  <h3 id="capabilities-heading">Agent capabilities</h3>
  <label class="check-field"><input type="checkbox" id="enable-notes" checked> Persistent notes</label>
  <p class="muted check-help">The agent can write, retrieve and search its own notes throughout a run.</p>
  <label class="check-field"><input type="checkbox" id="enable-rules" checked> Recurring decision rules</label>
  <p class="muted check-help">The agent can set conditional standing policy changes evaluated before each monthly close. Rules use the same validated player commands.</p>
</section>
<details class="disclosure"><summary>Tool definitions</summary>
  <p class="muted">Tools are supplied alongside the messages as a separate part of the request.</p>
  <label>Tool-definition overrides (JSON)<textarea id="tool-overrides" rows="8" spellcheck="false">{}</textarea></label><p class="muted helper">Override an existing tool’s description or parameter schema, or set enabled:false. BankSim still validates every action.</p><button class="button secondary compact" id="insert-tool-example">Insert override example</button><details class="disclosure"><summary>Available tool names</summary><p class="muted" id="available-tool-names"></p></details>
</details>
</section>
<div class="editor-settings">
<section class="panel"><h2>Eval settings</h2><label>Eval name<input id="name" placeholder="Liquidity planning comparison"></label><p class="muted helper">Used to identify the Eval in your history.</p><h3>Simulation</h3><label>BankSim API URL<input id="serverUrl" type="url" placeholder="http://127.0.0.1:3000"></label><p id="connection-status" class="muted helper" role="status">Enter a running BankSim API URL to load scenarios.</p><div class="row"><label>Scenario<select id="scenario"><option value="">Sandbox opening</option></select></label><label>Horizon (months)<input id="horizon" type="number" min="1" value="12"></label></div><div class="row"><label>Trials per model<input id="trial-count" type="number" min="1" max="20" step="1" value="1"></label><label>First simulation seed<input id="seed" type="number" min="0" step="1" value="1"></label></div><p class="muted helper">Each trial uses the next seed. All models start from the same bank in each trial.</p>
<label class="check-field"><input type="checkbox" id="passive-baseline" checked> Include do-nothing baseline</label><p class="muted check-help">Advances every trial to the horizon with unchanged policies and no model calls.</p>
<details class="disclosure"><summary>Start conditions &amp; run limits</summary><label>Start date<input id="startDate" type="date"></label><div class="row"><label>Maximum model turns<input id="turns" type="number" min="1" value="1000"></label><label>Maximum tool calls<input id="calls" type="number" min="1" value="5000"></label></div><label>Maximum consecutive turns without advancing<input id="no-progress" type="number" min="1" max="1000" value="12"></label><div class="row"><label>Total token budget (optional)<input id="token-total" type="number" min="1" max="1000000000000" step="1" placeholder="Unlimited"></label><label>Monthly token budget (optional)<input id="token-monthly" type="number" min="1" max="1000000000000" step="1" placeholder="Unlimited"></label></div><p class="muted helper">Per model run. Counts provider-reported input and output tokens. A single request may exceed the remaining allowance.</p></details></section>
<section class="panel"><h2>Models</h2><div id="candidates"></div><button class="button secondary compact" id="add-candidate">+ Add model</button> <button class="button secondary compact" id="add-claude">+ Add Claude</button><p class="muted trial-bar" id="trial-estimate" aria-live="polite"></p></section></div></div><div class="run-bar"><span class="muted" id="run-estimate">Same task and starting conditions for every model.</span><div class="toolbar"><button class="button secondary" id="view-prompt">View prompt</button><button class="button" id="run">Save and run Eval</button></div></div></section>
<section id="history-panel" role="tabpanel" aria-labelledby="tab-history" hidden><div class="history-heading"><div><h2>Historical runs</h2><p class="muted">Inspect model runs, transcripts and results.</p></div><div class="history-controls"><label>Search runs<input id="history-search" type="search" placeholder="Eval or model…"></label><label>Status<select id="history-status"><option value="">All statuses</option><option value="running">Running</option><option value="completed">Completed</option><option value="failed">Failed</option><option value="provisioning">Provisioning</option><option value="pending">Pending</option></select></label></div></div><div class="table-scroll"><table><thead><tr><th scope="col">Eval / model</th><th scope="col">Status</th><th scope="col" class="numeric">Months</th><th scope="col" class="numeric">Est. cost</th><th scope="col">Updated</th></tr></thead><tbody id="history"></tbody></table></div><p class="muted history-note">USD estimates from recorded usage; not a billing statement. <a href="https://developers.openai.com/api/docs/pricing" target="_blank" rel="noreferrer">OpenAI pricing</a> · 29 Nov 2026. <a href="https://platform.claude.com/docs/en/about-claude/pricing" target="_blank" rel="noreferrer">Anthropic pricing</a> · 29 Dec 2026.</p><details class="disclosure"><summary>Saved Eval definitions</summary><div id="saved" class="saved"></div></details><section id="run-inspector" class="panel" hidden><div class="inspector-heading"><h2>Run details</h2><button class="button secondary compact" id="close-inspector" aria-label="Close run details">Close</button></div><div id="details" class="results"></div></section></section>
<p id="notice" class="status-line" role="status" aria-live="polite"></p></main><dialog id="prompt-dialog" aria-labelledby="dialog-title"><div class="dialog-heading"><h2 id="dialog-title">Prompt preview</h2><button class="button secondary compact" id="close-dialog" aria-label="Close request preview">Close</button></div><p id="dialog-note" class="muted"></p><label>Candidate<select id="payload-candidate"></select></label><div class="message-preview" id="message-preview">
<h3>1. System instruction <span class="message-role">System message</span></h3><pre id="preview-system"></pre>
<h3>2. Opening briefing <span class="message-role">User message</span></h3><pre id="preview-briefing"></pre>
<h3>3. Task and objectives <span class="message-role">User message</span></h3><pre id="preview-task"></pre>
<div id="preview-budget-section" hidden><h3>4. Token allowance <span class="message-role">Generated system message</span></h3><pre id="preview-budget"></pre></div>
</div><details class="disclosure"><summary>Full request payload (JSON)</summary><pre id="prompt-preview"></pre><h3>Tool-definition overrides</h3><pre id="tool-preview"></pre></details></dialog>
<script>const SYSTEM_DEFAULT=${JSON.stringify(PLAYER_PROTOCOL_INSTRUCTIONS)};const BRIEFING_DEFAULT=${JSON.stringify(DEFAULT_OPENING_BRIEFING_TEMPLATE)};const TOKEN=${JSON.stringify(sessionToken)};const BASE=${JSON.stringify(basePath)};const api=async(path,method='GET',body)=>{const r=await fetch(BASE+path,{method,headers:{'x-banksim-studio-token':TOKEN,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const d=await r.json();if(!r.ok)throw Error(d.error||'Request failed');return d};const $=id=>document.getElementById(id);const notice=t=>$('notice').textContent=t;const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));let selected=null;let historyRuns=[];let candidateSequence=0;function activateTab(name,focus=false){for(const key of ['editor','history']){const active=key===name;const tab=$('tab-'+key);tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;$(key+'-panel').hidden=!active;if(active&&focus)tab.focus()}}for(const name of ['editor','history']){$('tab-'+name).onclick=()=>activateTab(name);$('tab-'+name).onkeydown=e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();activateTab(e.key==='Home'?'editor':e.key==='End'?'history':name==='editor'?'history':'editor',true)}}$('history-search').oninput=renderHistory;$('history-status').onchange=renderHistory;$('close-inspector').onclick=()=>{selected=null;$('run-inspector').hidden=true};
const objectiveValues=()=>[...$('objectives').querySelectorAll('input')].map(e=>e.value.trim()).filter(Boolean);
function composeTaskPrompt(){const objectives=objectiveValues();return $('prompt').value.trim()+String.fromCharCode(10,10)+'Objectives:'+String.fromCharCode(10)+objectives.map((item,i)=>(i+1)+'. '+item).join(String.fromCharCode(10))}
const toolSets=${JSON.stringify([buildPlayerTools(),buildPlayerTools({enableNotes:true}),buildPlayerTools({enableRules:true}),buildPlayerTools({enableNotes:true,enableRules:true})]).replaceAll('<', '\\u003c')};
const enabledTools=()=>toolSets[($('enable-notes').checked?1:0)+($('enable-rules').checked?2:0)];
function refreshToolNames(){$('available-tool-names').textContent=enabledTools().map(t=>t.function.name).join(', ')}
function updateTrialEstimate(){const count=Number($('trial-count').value),models=$('candidates').children.length;const safe=Number.isInteger(count)&&count>=1&&count<=20?count:0;const modelRuns=models*safe,baselineRuns=$('passive-baseline').checked?safe:0;const msg=modelRuns+' model run'+(modelRuns===1?'':'s')+(baselineRuns?' + '+baselineRuns+' passive run'+(baselineRuns===1?'':'s'):'');$('trial-estimate').textContent=msg+'. Each model run uses its own token and call budgets.';$('run-estimate').textContent=msg}

const anthropicCapabilities=${anthropicCapabilities.toString()};
const anthropicRequestSettings=${anthropicRequestSettings.toString()};
const anthropicTool=${anthropicTool.toString()};
const makeBudgetMessage=${tokenBudgetMessage.toString()};
const outputTokenLimit=${providerOutputTokenLimit.toString()};
function previewBudget(){const maxTotalTokens=$('token-total').value?Number($('token-total').value):null,maxMonthlyTokens=$('token-monthly').value?Number($('token-monthly').value):null;return {enforced:maxTotalTokens!==null||maxMonthlyTokens!==null,maxTotalTokens,maxMonthlyTokens,remainingTotalTokens:maxTotalTokens,remainingMonthlyTokens:maxMonthlyTokens,remainingTokens:maxTotalTokens===null?maxMonthlyTokens:maxMonthlyTokens===null?maxTotalTokens:Math.min(maxTotalTokens,maxMonthlyTokens)}}
let previewCandidates=[];
function parseToolOverrides(){const value=JSON.parse($('tool-overrides').value||'{}');if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Tool-definition overrides must be a JSON object');return value}function renderPromptPayload(){const candidate=previewCandidates[Number($('payload-candidate').value)]||{};const task=composeTaskPrompt();const briefing=$('briefing-template').value.replaceAll('{{briefing}}','[BankSim-generated briefing JSON appears here at run time]');const overrides=parseToolOverrides();
const tools=enabledTools().flatMap(({function:fn})=>{
  const override=overrides[fn.name]||{};
  return override.enabled===false ? [] : [{type:'function', ...fn, description:override.description??fn.description, parameters:override.parameters??fn.parameters}];
});
const messages=[
  {role:'system',content:$('system-instruction').value},
  {role:'user',content:briefing},
  {role:'user',content:task||'[task instruction and objectives appear here]'}
];
['preview-system','preview-briefing','preview-task'].forEach((id,i)=>{$(id).textContent=messages[i].content});
const isClaude=candidate.adapter==='anthropic-messages';
const isResponses=candidate.adapter==='openai-responses';
const budget=previewBudget(),budgetMessage=makeBudgetMessage(budget);
$('preview-budget-section').hidden=!budgetMessage;
$('preview-budget-section').querySelector('.message-role').textContent=isClaude?'Generated user message':'Generated system message';
$('preview-budget').textContent=budgetMessage?.content||'';
if(budgetMessage)messages.push(isClaude?{...budgetMessage,role:'user'}:budgetMessage);
const outputLimit=outputTokenLimit(budget.remainingTokens);
const tooSmall=isResponses&&budget.remainingTokens!==null&&budget.remainingTokens<16;
const model=candidate.model||'[select a model]';
const chatTools=tools.map(({type,...fn})=>({type,function:fn}));
let payload;
if(isClaude){
  payload={
    model, ...(messages[0].content.trim()?{system:messages[0].content}:{}), messages:messages.slice(1).filter(m=>m.content.trim()),
    ...anthropicRequestSettings(model,candidate.reasoningEffort,outputLimit),
    ...(tools.length?{
      tools:tools.map(anthropicTool),
      tool_choice:{type:'auto'}
    }:{})
  };
}else if(candidate.adapter==='mock'){
  payload={adapter:'mock',messages,tools:chatTools};
}else{
  payload={
    model,
    ...(isResponses?{
      input:messages,tools:tools.map(t=>({...t,strict:false})),tool_choice:'auto',parallel_tool_calls:false,store:false,
      include:['reasoning.encrypted_content'],...(candidate.reasoningEffort?{reasoning:{effort:candidate.reasoningEffort}}:{})
    }:{
      messages,tools:chatTools,tool_choice:'auto',...(candidate.reasoningEffort?{reasoning_effort:candidate.reasoningEffort}:{})
    }),
    ...(candidate.temperature!==undefined&&candidate.temperature!==''?{temperature:Number(candidate.temperature)}:{}),
    ...(outputLimit!==undefined?{[isResponses?'max_output_tokens':'max_completion_tokens']:outputLimit}:{})
  };
}
$('prompt-preview').textContent=JSON.stringify(tooSmall?{requestSkipped:true,reason:'The effective token allowance is below the Responses API minimum of 16 tokens. The harness will stop or advance passively according to the budget.',template:payload}:payload,null,2);
$('tool-preview').textContent=JSON.stringify(overrides,null,2);
}
function showPrompt(){try{previewCandidates=candidateData();if(!previewCandidates.length)throw Error('Add a model before previewing the prompt.');const select=$('payload-candidate');select.replaceChildren(...previewCandidates.map((candidate,index)=>{const option=document.createElement('option');option.value=String(index);option.textContent=candidate.label||candidate.model||('Candidate '+(index+1));return option}));$('dialog-note').textContent='These are the initial messages in the order the selected model receives them. BankSim fills any briefing placeholder at run time and refreshes the token allowance before each request when a budget is set. Expand the full request payload to inspect the adapter-specific format, tools and sampling settings.';renderPromptPayload();$('prompt-dialog').showModal()}catch(error){notice(error.message)}}
function addObjective(value=''){const d=document.createElement('div');d.className='objective';d.innerHTML='<input aria-label="Objective" placeholder="A plain-language objective"><button class="button secondary icon" aria-label="Remove objective" title="Remove objective">×</button>';d.querySelector('input').value=value;d.querySelector('button').onclick=()=>d.remove();$('objectives').append(d)}
const claudeDefaults={adapter:'anthropic-messages',providerName:'Anthropic',baseUrl:'https://api.anthropic.com/v1',apiKeyEnv:'ANTHROPIC_API_KEY'};
const openaiDefaults={providerName:'',baseUrl:'https://api.openai.com/v1',apiKeyEnv:'OPENAI_API_KEY'};
const anthropicOrigin=url=>{try{return new URL(url).origin==='https://api.anthropic.com'}catch{return false}};
function addCandidate(c={}){
  const n=++candidateSequence;
  c={label:'Model '+(n<=26?String.fromCharCode(64+n):n),...openaiDefaults,...c};
  const d=document.createElement('div');
  d.className='candidate';
  d.innerHTML='<div class="candidate-heading"><h3>Candidate '+($('candidates').children.length+1)+'</h3><button class="button secondary compact remove" aria-label="Remove candidate">Remove</button></div>'+
    '<label class="claude-picker" hidden>Claude model<select aria-label="Claude model" disabled></select></label>'+
    '<label>Model ID<input data-k="model" list="models-'+n+'" placeholder="Choose or enter a model ID"><datalist id="models-'+n+'"></datalist></label>'+
    '<div class="candidate-grid"><label>Display label<input data-k="label" placeholder="Model A"></label>'+
    '<label>Reasoning effort<select data-k="reasoningEffort" aria-describedby="effort-help-'+n+'"></select></label></div>'+
    '<p class="muted helper effort-help" id="effort-help-'+n+'" hidden></p>'+
    '<details class="disclosure"><summary>Provider &amp; sampling settings</summary>'+
    '<label>Adapter<select data-k="adapter"><option value="openai-responses">OpenAI Responses API</option><option value="openai-compatible">OpenAI-compatible Chat Completions</option><option value="anthropic-messages">Anthropic Messages API</option><option value="mock">Deterministic mock</option></select></label>'+
    '<label>Provider name for result provenance (optional)<input data-k="providerName" placeholder="Inferred from provider endpoint"></label>'+
    '<label>Provider endpoint<input data-k="baseUrl" placeholder="https://api.openai.com/v1"></label>'+
    '<label>API-key environment variable<input data-k="apiKeyEnv" placeholder="OPENAI_API_KEY"></label>'+
    '<p class="muted helper">Keys stay on the Studio server. Enter the variable name, not the secret.</p>'+
    '<label>Temperature (optional)<input data-k="temperature" type="number" min="0" max="2" step="0.1"></label>'+
    '<p class="muted helper luna-help">Luna tool calls use Responses API with reasoning enabled. Chat Completions requires reasoning effort none.</p>'+
    '<button class="button secondary compact load-models">Refresh model list</button><span class="muted model-status" role="status"></span></details>';
  const field=k=>d.querySelector('[data-k="'+k+'"]');
  const model=field('model'),adapter=field('adapter'),endpoint=field('baseUrl'),key=field('apiKeyEnv');
  const effort=field('reasoningEffort'),help=d.querySelector('.effort-help'),picker=d.querySelector('.claude-picker select');
  const refresh=d.querySelector('.load-models'),status=d.querySelector('.model-status'),list=d.querySelector('datalist');
  const isNative=()=>adapter.value==='anthropic-messages';
  const isClaude=()=>isNative()||anthropicOrigin(endpoint.value);
  const updateControls=()=>{
    const mock=adapter.value==='mock',claude=isClaude()&&!mock;
    endpoint.readOnly=isNative();
    endpoint.disabled=key.disabled=refresh.disabled=mock;
    picker.closest('label').hidden=!isNative();
    field('temperature').disabled=mock||claude;
    field('temperature').closest('label').hidden=claude;
    d.querySelector('.luna-help').hidden=claude||mock;
    const choices=mock?[]:isNative()?anthropicCapabilities(model.value.trim()).efforts:
      claude?[]:['none','minimal','low','medium','high','xhigh','max'];
    const current=effort.value;
    effort.replaceChildren(new Option('Provider default',''),...choices.map(value=>new Option(value,value)));
    effort.value=choices.includes(current)?current:'';
    effort.disabled=!choices.length;
    help.hidden=!claude||choices.length>0;
    help.textContent=!isNative()?'Use the Anthropic Messages API to select Claude reasoning effort.':
      !model.value.trim()?'Select a Claude model to see its effort settings.':'Only the default effort is available for this model.';
  };
  let catalogueRequest=0;
  refresh.onclick=async()=>{
    const request=++catalogueRequest;
    status.textContent='Loading…';
    picker.replaceChildren(new Option('Loading Claude models…',''));
    picker.disabled=true;
    try{
      const defaults=isNative()?claudeDefaults:openaiDefaults;
      const result=await api('/api/models','POST',{baseUrl:endpoint.value.trim()||defaults.baseUrl,apiKeyEnv:key.value.trim()||defaults.apiKeyEnv});
      if(request!==catalogueRequest)return;
      list.replaceChildren(...result.models.map(id=>new Option(id,id)));
      if(isNative()){
        picker.replaceChildren(new Option(result.models.length?'Select a Claude model':'No Claude models returned',''),...result.models.map(id=>new Option(id,id)));
        picker.disabled=!result.models.length;
        picker.value=model.value;
      }
      status.textContent=result.models.length?result.models.length+' models available':'No models returned';
    }catch(err){
      if(request!==catalogueRequest)return;
      status.textContent=err.message;
      if(isNative()){
        picker.replaceChildren(new Option('Could not load Claude models',''));
        d.querySelector('details').open=true;
      }
    }
  };
  picker.onchange=()=>{model.value=picker.value;updateControls()};
  model.oninput=()=>{picker.value=model.value.trim();updateControls()};
  const clearCatalogue=()=>{catalogueRequest++;list.replaceChildren();picker.replaceChildren();picker.disabled=true;status.textContent=''};
  endpoint.oninput=()=>{clearCatalogue();updateControls()};
  key.oninput=clearCatalogue;
  adapter.onchange=()=>{
    if(isNative()||(adapter.value==='openai-responses'&&anthropicOrigin(endpoint.value))){
      const defaults=isNative()?claudeDefaults:openaiDefaults;
      const changedProvider=anthropicOrigin(endpoint.value)!==isNative();
      for(const [name,value] of Object.entries(defaults))field(name).value=value;
      if(changedProvider){model.value='';effort.value='';field('temperature').value=''}
      clearCatalogue();
      updateControls();
      refresh.click();
    }else updateControls();
  };
  for(const [name,value] of Object.entries(c)){const el=field(name);if(el)el.value=value}
  updateControls();
  if(c.reasoningEffort&&!effort.disabled)effort.value=c.reasoningEffort;
  d.querySelector('.remove').onclick=()=>{d.remove();[...$('candidates').querySelectorAll('h3')].forEach((h,i)=>h.textContent='Candidate '+(i+1));updateTrialEstimate()};
  $('candidates').append(d);
  updateTrialEstimate();
  if(!refresh.disabled)refresh.click();
}
const candidateData=()=>[...$('candidates').children].map(d=>Object.fromEntries([...d.querySelectorAll('[data-k]:enabled')].map(e=>[e.dataset.k,e.value.trim()]).filter(([,v])=>v!==''))).map(c=>({...c,temperature:c.temperature!==undefined&&c.temperature!==''?Number(c.temperature):undefined}));
async function refresh(){const e=await api('/api/evals');$('saved').innerHTML='';for(const x of e){const b=document.createElement('button');b.textContent=x.name+' · '+x.status;b.onclick=()=>openRun(x.id);$('saved').append(b)}if(!e.length)$('saved').innerHTML='<span class="muted">No saved Evals yet</span>';await refreshHistory()}
async function refreshHistory(){historyRuns=await api('/api/history');renderHistory()}
function renderHistory(){const search=$('history-search').value.trim().toLowerCase(),status=$('history-status').value;const runs=historyRuns.filter(x=>(!status||x.status===status)&&(!search||[x.evalName,x.candidateLabel,x.model,x.runId].some(value=>String(value||'').toLowerCase().includes(search))));const html=runs.map(x=>{const cost=typeof x.estimatedUsd==='number'?'$'+x.estimatedUsd.toFixed(4):'—';const date=x.updatedAt?new Date(x.updatedAt).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'—';return '<tr><td><button class="run-link" data-eval="'+esc(x.evalId)+'" data-candidate="'+esc(x.candidateId)+'">'+esc(x.evalName)+'</button><small>'+esc(x.candidateLabel||x.model)+' · '+esc(x.model)+(x.trialIndex!==undefined?' · Trial '+(Number(x.trialIndex)+1)+' · seed '+esc(x.seed):'')+'</small></td><td><span class="status" data-status="'+esc(x.status)+'">'+esc(x.status)+'</span></td><td class="numeric">'+esc(x.simulationStep??'—')+' / '+esc(x.horizonMonths??'—')+'</td><td class="numeric" title="'+(typeof x.estimatedUsd==='number'?'Estimated USD':'Usage or pricing unavailable')+'">'+cost+'</td><td>'+esc(date)+'</td></tr>'}).join('')||'<tr><td colspan="5" class="empty">'+(historyRuns.length?'No matching runs.':'No runs yet. Start an Eval to see its results here.')+'</td></tr>';if($('history').innerHTML!==html){$('history').innerHTML=html;for(const button of $('history').querySelectorAll('[data-eval]'))button.onclick=()=>openRun(button.dataset.eval,button.dataset.candidate)}}
let scenarioRequest=0, scenarioLoadedUrl='', scenarioLoadingUrl='';
function resetScenarios(){
  scenarioRequest++;
  scenarioLoadedUrl=scenarioLoadingUrl='';
  $('scenario').innerHTML='<option value="">Sandbox opening</option>';
  $('horizon').removeAttribute('max');
  $('connection-status').textContent='Enter a running BankSim API URL to load scenarios.';
}
async function scenarios(){
  const serverUrl=$('serverUrl').value.trim();
  if(!serverUrl)return resetScenarios();
  if(serverUrl===scenarioLoadedUrl||serverUrl===scenarioLoadingUrl)return;
  resetScenarios();
  const request=++scenarioRequest;
  scenarioLoadingUrl=serverUrl;
  $('connection-status').textContent='Connecting…';
  try{
    const result=await api('/api/scenarios','POST',{serverUrl});
    if(request!==scenarioRequest||$('serverUrl').value.trim()!==serverUrl)return;
    for(const scenario of result.scenarios)$('scenario').add(new Option(scenario.name,scenario.id));
    $('horizon').max=result.runtime.maxHorizonMonths;
    scenarioLoadedUrl=serverUrl;
    $('connection-status').textContent='Connected · '+result.scenarios.length+' scenarios available';
  }catch(e){
    if(request===scenarioRequest)$('connection-status').textContent=e.message;
  }finally{
    if(request===scenarioRequest)scenarioLoadingUrl='';
  }
}
async function openRun(id,candidateId){activateTab('history');
  try{await show(id)}catch(e){notice(e.message);return}
  if(selected!==id)return;
  const target=candidateId?[...$('details').querySelectorAll('.result')].find(el=>el.dataset.candidate===candidateId):null;(target||$('run-inspector')).scrollIntoView({behavior:'smooth',block:'start'})}
function elapsedLabel(value){if(!value)return '—';const seconds=Math.max(0,Math.floor((Date.now()-new Date(value).getTime())/1000));return seconds<60?(Math.floor(seconds/10)*10)+'s':Math.floor(seconds/60)+'m '+(seconds%60)+'s'}
function candidateForRun(c,settings){return c.baseline?{id:'passive-baseline',label:'Do nothing',model:'Passive baseline',adapter:'No model calls'}:(settings.candidates.find(x=>x.id===(c.modelCandidateId||c.candidateId))||{})}
function budgetStatus(budget){if(!budget||!budget.enforced)return '';return '<p class="muted budget-status">Tokens: '+esc(metricValue(budget.usedTotalTokens))+(budget.maxTotalTokens!==null?' / '+esc(metricValue(budget.maxTotalTokens)):'')+' total · '+esc(metricValue(budget.usedMonthlyTokens))+(budget.maxMonthlyTokens!==null?' / '+esc(metricValue(budget.maxMonthlyTokens)):'')+' this month'+(budget.unknownUsageRecords?' · usage unavailable for '+esc(budget.unknownUsageRecords)+' request(s)':'')+'</p>'}
function trialLabel(c,settings){const candidate=candidateForRun(c,settings);return (candidate.label||candidate.model||c.candidateId)+((settings.trialCount||1)>1?' · Trial '+(Number(c.trialIndex??0)+1):'')}
function renderProgressChart(candidates,settings){const colours=['#176b52','#3d6fa8','#a7642a','#7455a5','#b14444','#508a91'];const series=candidates.map((c,i)=>({c,i,points:c.progressSamples||[]})).filter(x=>x.points.length);if(!series.length)return '<div class="chart-empty">Progress graph appears as each model reports its first update. Models run sequentially; queued models remain visible below.</div>';const maxTurns=Math.max(1,...series.flatMap(x=>x.points.map(p=>Number(p.modelTurns)||0)));const horizon=Math.max(1,Number(settings.horizonMonths)||1);const x=t=>48+(Math.max(0,Number(t)||0)/maxTurns)*520;const y=m=>176-(Math.max(0,Math.min(horizon,Number(m)||0))/horizon)*140;const grid=[0,Math.ceil(horizon/2),horizon].map((month,i)=>'<line x1="48" y1="'+y(month)+'" x2="568" y2="'+y(month)+'" stroke="#e6ebe8"/><text x="40" y="'+(y(month)+4)+'" text-anchor="end" fill="#69756f" font-size="10">'+month+'</text>').join('');const paths=series.map(({c,i,points})=>{const coords=points.map(p=>x(p.modelTurns)+','+y(p.simulationStep)).join(' ');const last=points[points.length-1];return '<polyline fill="none" stroke="'+colours[i%colours.length]+'" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="'+coords+'"/><circle cx="'+x(last.modelTurns)+'" cy="'+y(last.simulationStep)+'" r="4" fill="'+colours[i%colours.length]+'"/>'}).join('');const legend=series.map(({c,i})=>{const candidate=candidateForRun(c,settings);return '<span><i style="background:'+colours[i%colours.length]+'"></i>'+esc(trialLabel(c,settings))+'</span>'}).join('');return '<div class="progress-chart"><div class="chart-heading"><strong>Simulation progress by model turn</strong><span>Months advanced</span></div><svg viewBox="0 0 600 214" role="img" aria-label="Simulation months advanced by model turn for each candidate"><line x1="48" y1="36" x2="48" y2="176" stroke="#aab6b0"/><line x1="48" y1="176" x2="568" y2="176" stroke="#aab6b0"/>'+grid+paths+'<text x="308" y="205" text-anchor="middle" fill="#69756f" font-size="10">Model turns (up to '+maxTurns+')</text></svg><div class="chart-legend">'+legend+'</div></div>'}
const economicFields={
  marketCap:{label:'Market capitalisation',unit:'£m'},totalCapital:{label:'Total regulatory capital',unit:'£m'},sharePrice:{label:'Share price',unit:'£'},
  totalAssets:{label:'Total assets',unit:'£m'},cumulativeProfit:{label:'Cumulative net income',unit:'£m'},
  netIncome:{label:'Monthly net income',unit:'£m'},customerDeposits:{label:'Customer deposits',unit:'£m'},
  grossLoans:{label:'Gross loans',unit:'£m'},dividends:{label:'Monthly dividends',unit:'£m'},cumulativeDividends:{label:'Cumulative dividends',unit:'£m'},
  cet1:{label:'CET1 ratio',unit:'%'},lcr:{label:'Liquidity coverage ratio',unit:'%'},
  nsfr:{label:'Net stable funding ratio',unit:'%'},leverage:{label:'Leverage ratio',unit:'%'},
  cet1Headroom:{label:'CET1 headroom',unit:'pp'}
};
let economicMetric='marketCap';
const economicColours=['#176b52','#3d6fa8','#a7642a','#7455a5','#b14444','#508a91','#c18579','#5c6a33','#40559a'];
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const metricValue=value=>finite(value)?new Intl.NumberFormat('en-GB',{maximumFractionDigits:2}).format(value):'—';
const tickValue=value=>new Intl.NumberFormat('en-GB',{notation:'compact',maximumFractionDigits:2}).format(value);
function renderEconomicChart(candidates,settings){
  const metric=economicFields[economicMetric],horizon=Math.max(1,Number(settings.horizonMonths)||1);
  const groups=new Map();
  const series=[];
  for(const c of candidates){
    const points=(c.result?.economicMetrics||c.economicMetrics||[]).filter(p=>finite(p.step)&&finite(p[economicMetric])).sort((a,b)=>a.step-b.step);
    if(!points.length)continue;
    const key=c.baseline?'passive-baseline':(c.modelCandidateId||c.candidateId);
    if(!groups.has(key))groups.set(key,{color:c.baseline?'#68757b':economicColours[groups.size%economicColours.length],label:candidateForRun(c,settings).label||key,baseline:c.baseline});
    series.push({c,points,group:groups.get(key)});
  }
  if(!series.length)return '<div class="chart-empty">Economic histories appear as trials finish or are stopped. Select any metric to compare the recorded results.</div>';
  const values=series.flatMap(item=>item.points.map(p=>p[economicMetric]));let lo=Math.min(...values),hi=Math.max(...values);
  const span=hi-lo;if(span===0){const padding=Math.max(1,Math.abs(lo)*.05);lo-=padding;hi+=padding}else{lo-=span*.07;hi+=span*.07}
  const px=step=>64+Math.max(0,Math.min(horizon,step))/horizon*508;
  const py=value=>216-(value-lo)/(hi-lo)*180;
  const grids=Array.from({length:5},(_,i)=>lo+(hi-lo)*i/4).map(v=>'<line x1="64" y1="'+py(v)+'" x2="572" y2="'+py(v)+'" stroke="#e6ebe8"/><text x="56" y="'+(py(v)+4)+'" font-size="10" fill="#69756f" text-anchor="end">'+esc(tickValue(v))+'</text>').join('');
  const months=[...new Set([0,Math.round(horizon/4),Math.round(horizon/2),Math.round(3*horizon/4),horizon])];
  const xs=months.map(m=>'<text x="'+px(m)+'" y="235" font-size="10" fill="#69756f" text-anchor="middle">'+m+'</text>').join('');
  const lines=series.map(({c,points,group})=>{const coords=points.map(p=>px(p.step)+','+py(p[economicMetric])).join(' ');const last=points.at(-1);return '<g><title>'+esc(trialLabel(c,settings))+' · '+esc(metricValue(last[economicMetric]))+' '+esc(metric.unit)+'</title><polyline fill="none" stroke="'+group.color+'" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" opacity=".78" '+(group.baseline?'stroke-dasharray="6 4" ':'')+'points="'+coords+'"/><circle cx="'+px(last.step)+'" cy="'+py(last[economicMetric])+'" r="3" fill="'+group.color+'"/></g>'}).join('');
  const legend=[...groups.values()].map(g=>'<span><i style="background:'+g.color+'"></i>'+esc(g.label+(g.baseline?' (dashed)':''))+'</span>').join('');
  return '<div class="chart-heading"><strong>'+esc(metric.label)+'</strong><span>'+esc(metric.unit)+'</span></div><svg viewBox="0 0 600 255" role="img" aria-label="'+esc(metric.label)+' over simulation months"><line x1="64" y1="36" x2="64" y2="216" stroke="#aab6b0"/><line x1="64" y1="216" x2="572" y2="216" stroke="#aab6b0"/>'+grids+xs+lines+'<text x="318" y="250" text-anchor="middle" fill="#69756f" font-size="10">Simulation month</text></svg><div class="chart-legend">'+legend+'</div><p class="muted chart-disclaimer">Each line is one trial, stopping at its final recorded month.</p>';
}
function renderAggregate(aggregate){
  if(!Array.isArray(aggregate)||!aggregate.length)return '';
  const metric=economicFields[economicMetric];
  const rows=aggregate.map(group=>{const stat=group.metrics?.[economicMetric]||{},paired=group.pairedVsBaseline?.[economicMetric]||{};return '<tr><td><strong>'+esc(group.label||group.model||group.modelCandidateId)+'</strong></td><td class="numeric">'+esc(group.survivedRuns??0)+' / '+esc(group.totalRuns??0)+'</td><td class="numeric">'+esc(group.bankFailures??0)+'</td><td class="numeric">'+esc(group.earlyFinishes??0)+'</td><td class="numeric">'+esc(group.budgetExhausted??0)+'</td><td class="numeric">'+esc(group.failedRuns??0)+'</td><td class="numeric">'+esc(stat.n??0)+'</td><td class="numeric">'+esc(metricValue(stat.mean))+'</td><td class="numeric">'+esc(metricValue(stat.median))+'</td><td class="numeric">'+esc(finite(stat.min)&&finite(stat.max)?metricValue(stat.min)+' – '+metricValue(stat.max):'—')+'</td><td class="numeric">'+esc(metricValue(stat.stdDev))+'</td><td class="numeric">'+esc(finite(paired.mean)?metricValue(paired.mean)+' (n='+String(paired.n)+')':'—')+'</td></tr>'}).join('');
  return '<section class="aggregate-panel"><h3>Trial comparison · '+esc(metric.label)+' ('+esc(metric.unit)+')</h3><div class="table-scroll"><table><thead><tr><th>Model</th><th class="numeric">Horizon reached</th><th class="numeric">Bank failures</th><th class="numeric">Early finishes</th><th class="numeric">Budget stops</th><th class="numeric">Other failures</th><th class="numeric">Observations</th><th class="numeric">Mean</th><th class="numeric">Median</th><th class="numeric">Range</th><th class="numeric">Std dev</th><th class="numeric">Mean vs passive</th></tr></thead><tbody>'+rows+'</tbody></table></div><p class="muted chart-disclaimer">Statistics and paired differences use full-horizon outcomes only. Paired differences compare the same seed. Failed and early-terminated trials are recorded separately.</p></section>';
}
function renderEconomicSection(candidates,settings,aggregate){
  const options=Object.entries(economicFields).map(([key,metric])=>'<option value="'+key+'"'+(key===economicMetric?' selected':'')+'>'+esc(metric.label)+' ('+esc(metric.unit)+')</option>').join('');
  return '<section class="progress-chart economic-chart"><div class="chart-options"><label>Economic metric<select id="economic-metric">'+options+'</select></label></div><div id="economic-chart-content">'+renderEconomicChart(candidates,settings)+'</div><div id="economic-aggregate">'+renderAggregate(aggregate)+'</div></section>';
}
let inspectionRequest=0;
async function show(id){
  const request=++inspectionRequest;
  if(selected!==id){
    selected=id;
    $('run-inspector').hidden=true;
    $('details').replaceChildren();
    delete $('details').dataset.rendered;
  }
  const d=await api('/api/evals/'+encodeURIComponent(id));
  if(selected!==id||request!==inspectionRequest)return;
  $('run-inspector').hidden=false;const openMenus=[...$('details').querySelectorAll('details[open]')].map(el=>el.dataset.candidate||el.className);const m=d.manifest;const settings=d.definition;const activeCandidates=m.candidates.filter(c=>c.status!=='deleted');const candidateHtml=activeCandidates.map((c,index)=>{const candidate=candidateForRun(c,settings);const telemetry=c.telemetry||{};const running=c.status==='running'||c.status==='provisioning';const displayStatus=c.status==='pending'&&d.running?'queued':c.status;const step=Number(telemetry.simulationStep??c.result?.simulationStep)||0;const horizon=Math.max(1,Number(settings.horizonMonths)||1);const progress=Math.min(100,Math.round(step/horizon*100));const activity=telemetry.lastActivityAt?'<small>Last activity '+esc(elapsedLabel(telemetry.lastActivityAt))+' ago</small>':'';const liveMetrics=telemetry.modelTurns!==undefined?'<div class="telemetry-metrics"><span><strong>'+esc(telemetry.modelTurns)+'</strong> turns</span><span><strong>'+esc(telemetry.toolCalls)+'</strong> tool calls</span><span><strong>'+esc(step)+' / '+esc(horizon)+'</strong> months</span><span><strong>'+esc(telemetry.noProgressTurns)+' / '+esc(telemetry.maxNoProgressTurns)+'</strong> no-progress</span><span><strong>'+(typeof telemetry.estimatedUsd==='number'?'$'+Number(telemetry.estimatedUsd).toFixed(4):'—')+'</strong> est. cost</span></div>':'';const result=c.result?'<p class="result-end">End: '+esc(c.result.terminalReason)+' · month '+esc(c.result.simulationStep)+' · turns '+esc(c.result.modelTurns)+' · tool calls '+esc(c.result.toolCalls)+(c.result.scenarioScore===null?'':' · BankSim score '+esc(c.result.scenarioScore))+(c.result.usage&&typeof c.result.usage.estimatedUsd==='number'?' · estimated model cost $'+Number(c.result.usage.estimatedUsd).toFixed(4):'')+'</p>':'';return '<article class="result candidate-live" data-candidate="'+esc(c.candidateId)+'"><div class="candidate-live-heading"><div><strong>'+esc(trialLabel(c,settings))+'</strong><small>'+esc(candidate.model||'')+' · '+esc(candidate.adapter||'')+(c.seed!==undefined?' · seed '+esc(c.seed):'')+(candidate.reasoningEffort?' · reasoning '+esc(candidate.reasoningEffort)+(candidate.adapter==='openai-compatible'&&anthropicOrigin(candidate.baseUrl)?' (ignored by compatibility API)':''):'')+'</small></div><span class="status" data-status="'+esc(displayStatus)+'">'+esc(displayStatus)+'</span></div>'+(running||c.status==='pending'?'<p class="candidate-phase">'+esc(telemetry.phase||(displayStatus==='queued'?'Waiting for its turn':'Waiting to start'))+(telemetry.phaseStartedAt?' · '+esc(elapsedLabel(telemetry.phaseStartedAt)):'')+'</p>':'')+'<div class="progress-track" role="progressbar" aria-label="'+esc((candidate.label||candidate.model||'Candidate')+' simulation progress')+'" aria-valuemin="0" aria-valuemax="'+horizon+'" aria-valuenow="'+step+'"><span style="width:'+progress+'%"></span></div><div class="progress-caption"><span>'+esc(step)+' of '+esc(horizon)+' months</span><span>'+progress+'%</span></div>'+liveMetrics+budgetStatus(telemetry.tokenBudget||c.result?.tokenBudget)+activity+(c.error?'<p class="error">'+esc(c.error)+'</p>':'')+result+(c.result?.warnings||[]).map(w=>'<p class="error">'+esc(w)+'</p>').join('')+(c.runId?'<p><a href="#" data-candidate="'+esc(c.candidateId)+'" data-artifact="transcript">Transcript</a> · <a href="#" data-candidate="'+esc(c.candidateId)+'" data-artifact="export">Player export</a> · <a href="#" data-candidate="'+esc(c.candidateId)+'" data-artifact="scenario">Scenario report</a></p>':'')+'<details class="disclosure" data-candidate="'+esc(c.candidateId)+'"><summary>Manage this run</summary><div class="toolbar">'+(c.runId?'<button class="button danger" data-delete-run="'+esc(c.candidateId)+'">Delete BankSim database run and local artifacts</button>':'')+' <button class="button secondary" data-remove-history="'+esc(c.candidateId)+'">Remove from Studio history only</button></div></details></article>'}).join('');const task='<details class="disclosure run-task"><summary>Task instruction and objectives</summary><pre>'+esc(settings.prompt)+'</pre><ol>'+(settings.objectives||[]).map(o=>'<li>'+esc(o)+'</li>').join('')+'</ol></details>';
  const detailsHtml='<div class="run-summary"><div><strong>'+esc(settings.name)+'</strong> <span class="status" data-status="'+esc(m.status)+'">'+esc(m.status)+'</span></div><p>Scenario: '+esc(settings.scenarioId||'Sandbox opening')+' · start '+esc(settings.startDate)+' · first seed '+esc(settings.seed)+' · '+esc(settings.trialCount||1)+' trial(s) · horizon '+esc(settings.horizonMonths)+' months</p><p class="muted">Trials run sequentially. Each seed is shared by every model and the passive baseline when enabled.</p></div>'+task+renderProgressChart(activeCandidates,settings)+renderEconomicSection(activeCandidates,settings,d.aggregate)+'<div class="candidate-live-grid">'+candidateHtml+'</div>'+(d.running?'<button id="stop" class="button secondary">Stop after current safe step</button>':(m.status==='draft'?'<button id="start-draft" class="button">Start saved Eval</button>':activeCandidates.some(c=>c.status!=='completed')&&['partial','failed','running'].includes(m.status)?'<button id="resume" class="button">Resume unfinished candidates</button>':''))+'<details class="disclosure run-limits"><summary>Run limits</summary><p>'+esc(settings.maxModelTurns)+' turns / '+esc(settings.maxToolCalls)+' tool calls / '+esc(settings.maxNoProgressTurns)+' consecutive non-advancing turns'+(settings.maxTotalTokens?' · '+esc(settings.maxTotalTokens)+' total tokens':'')+(settings.maxMonthlyTokens?' · '+esc(settings.maxMonthlyTokens)+' tokens per month':'')+'</p></details>';if($('details').dataset.rendered===detailsHtml)return;$('details').dataset.rendered=detailsHtml;$('details').innerHTML=detailsHtml;const metricSelect=$('economic-metric');if(metricSelect)metricSelect.onchange=()=>{economicMetric=metricSelect.value;$('economic-chart-content').innerHTML=renderEconomicChart(activeCandidates,settings);$('economic-aggregate').innerHTML=renderAggregate(d.aggregate)};for(const menu of $('details').querySelectorAll('details'))menu.open=openMenus.includes(menu.dataset.candidate||menu.className);for(const button of $('details').querySelectorAll('[data-delete-run]'))button.onclick=async()=>{const candidateId=button.dataset.deleteRun;if(!confirm('Permanently delete this BankSim API run, its checkpoints and audit history, plus this candidate’s local artifacts? This cannot be undone.'))return;button.disabled=true;try{await api('/api/evals/'+encodeURIComponent(id)+'/candidates/'+encodeURIComponent(candidateId),'DELETE');notice('BankSim database run and local candidate artifacts deleted.');await refresh();if(selected===id)await show(id)}catch(e){notice(e.message);button.disabled=false}};for(const button of $('details').querySelectorAll('[data-remove-history]'))button.onclick=async()=>{const candidateId=button.dataset.removeHistory;if(!confirm('Remove this candidate and its artifacts from the Studio history? This does not delete a BankSim database run.'))return;button.disabled=true;try{await api('/api/evals/'+encodeURIComponent(id)+'/candidates/'+encodeURIComponent(candidateId)+'/archive','DELETE');notice('Removed the local Studio history and artifacts; the BankSim database was not changed.');await refresh();if(selected===id)await show(id)}catch(e){notice(e.message);button.disabled=false}};const start=$('start-draft');if(start)start.onclick=()=>runExisting(id,false);const r=$('resume');if(r)r.onclick=()=>runExisting(id,true);const s=$('stop');if(s)s.onclick=async()=>{try{await api('/api/evals/'+encodeURIComponent(id)+'/stop','POST',{});notice('Stop requested; the current safe operation will finish.')}catch(e){notice(e.message)}}}
document.addEventListener('click',async e=>{const a=e.target.closest('a[data-artifact]');if(!a)return;e.preventDefault();try{const url=BASE+'/api/evals/'+encodeURIComponent(selected)+'/artifact/'+encodeURIComponent(a.dataset.candidate)+'?name='+encodeURIComponent(a.dataset.artifact);const r=await fetch(url,{headers:{'x-banksim-studio-token':TOKEN}});if(!r.ok)throw Error((await r.json()).error||'Artifact unavailable');const blob=await r.blob(),link=document.createElement('a');link.href=URL.createObjectURL(blob);link.download=a.dataset.candidate+'-'+a.dataset.artifact+(a.dataset.artifact==='transcript'?'.jsonl':'.json');link.click();URL.revokeObjectURL(link.href)}catch(err){notice(err.message)}});
async function runExisting(id,resume){
  const button=id===selected?($('resume')||$('start-draft')):null;
  if(button)button.disabled=true;
  try{
    notice('Starting sequential run…');
    await api('/api/evals/'+encodeURIComponent(id)+'/'+(resume?'resume':'run'),'POST',{});
    notice('Eval accepted. Follow progress in Run details.');
  }catch(e){notice(e.message)}
  try{await Promise.all([openRun(id),refresh()])}
  catch(e){notice(e.message)}
  finally{if(button)button.disabled=false}
}
$('add-objective').onclick=()=>addObjective();$('add-candidate').onclick=()=>addCandidate();$('add-claude').onclick=()=>addCandidate(claudeDefaults);$('view-prompt').onclick=()=>showPrompt();$('payload-candidate').onchange=()=>{try{renderPromptPayload()}catch(error){$('prompt-preview').textContent=error.message}};$('close-dialog').onclick=()=>$('prompt-dialog').close();$('insert-tool-example').onclick=()=>$('tool-overrides').value=JSON.stringify({get_overview:{description:'Explain the bank overview before making decisions.'},get_player_export:{enabled:false}},null,2);$('run').onclick=async()=>{if($('run').disabled)return;$('run').disabled=true;try{
  if(!$('serverUrl').value.trim())throw Error('Enter the BankSim API URL.');
  if(scenarioLoadingUrl)throw Error('Wait for BankSim to connect before starting the Eval.');
  if(!scenarioLoadedUrl)await scenarios();
  if(!scenarioLoadedUrl)throw Error($('connection-status').textContent);
  if($('horizon').validity.rangeOverflow)throw Error('This BankSim server supports up to '+$('horizon').max+' months.');
  if(!$('seed').value)throw Error('Enter a simulation seed.');
  for(const id of ['trial-count','seed','token-total','token-monthly']){if(!$(id).checkValidity())throw Error('Enter a valid '+({ 'trial-count':'trial count','seed':'simulation seed','token-total':'total token budget','token-monthly':'monthly token budget'})[id]+'.')}
  const data={trialCount:Number($('trial-count').value),includePassiveBaseline:$('passive-baseline').checked,enableNotes:$('enable-notes').checked,enableRules:$('enable-rules').checked,...($('token-total').value?{maxTotalTokens:Number($('token-total').value)}:{}),...($('token-monthly').value?{maxMonthlyTokens:Number($('token-monthly').value)}:{}),name:$('name').value,prompt:$('prompt').value,systemInstruction:$('system-instruction').value,openingBriefingTemplate:$('briefing-template').value,toolDefinitionOverrides:parseToolOverrides(),objectives:objectiveValues(),serverUrl:$('serverUrl').value,scenarioId:$('scenario').value||null,seed:Number($('seed').value),startDate:$('startDate').value,horizonMonths:Number($('horizon').value),maxModelTurns:Number($('turns').value),maxToolCalls:Number($('calls').value),maxNoProgressTurns:Number($('no-progress').value),candidates:candidateData()};const saved=await api('/api/evals','POST',data);await runExisting(saved.id,false)}catch(e){notice(e.message)}finally{$('run').disabled=false}};
$('trial-count').addEventListener('input',updateTrialEstimate);$('passive-baseline').onchange=updateTrialEstimate;$('enable-notes').onchange=refreshToolNames;$('enable-rules').onchange=refreshToolNames;refreshToolNames();
$('system-instruction').value=SYSTEM_DEFAULT;$('briefing-template').value=BRIEFING_DEFAULT;addObjective();addCandidate();$('startDate').value=new Date().toISOString().slice(0,10);$('serverUrl').addEventListener('input',resetScenarios);$('serverUrl').addEventListener('change',scenarios);$('serverUrl').addEventListener('blur',scenarios);$('serverUrl').value=${JSON.stringify(localServerUrl).replaceAll('<', '\\u003c')};
if($('serverUrl').value)scenarios();
async function poll(){
  try{await Promise.all([selected?show(selected):null,refresh()])}
  catch(e){notice(e.message)}
  finally{setTimeout(poll,4000)}
}
poll();
</script></body></html>`;
