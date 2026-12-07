import ts from 'typescript';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
const approximate = new Set(['exp','expm1','log','log1p','log2','log10','pow','sin','cos','tan','asin','acos','atan','atan2','sinh','cosh','tanh','asinh','acosh','atanh','cbrt','sqrt','hypot']);
const found = new Map();
function scan(path) {
  if (statSync(path).isDirectory()) { for (const name of readdirSync(path)) scan(join(path,name)); return; }
  if (!/\.(ts|tsx)$/.test(path) || /\.(test|spec)\./.test(path) || path.endsWith('.d.ts') || path.includes('/portableMath.')) return;
  const code = readFileSync(path,'utf8');
  const sf = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  function editsFor(root) {
    const edits = [];
    const walk = node => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken) {
        const render = child => {
          const start = child.getStart(sf);
          let s = code.slice(start,child.getEnd());
          for (const e of editsFor(child).reverse()) s = s.slice(0,e.start-start)+e.text+s.slice(e.end-start);
          return s;
        };
        edits.push({start:node.getStart(sf),end:node.getEnd(),text:'simulationMath.pow('+render(node.left)+', '+render(node.right)+')'});
        found.set('**',(found.get('**')??0)+1);
        return;
      }
      if (ts.isPropertyAccessExpression(node) && node.expression.getText(sf)==='Math' && approximate.has(node.name.text)) {
        edits.push({start:node.expression.getStart(sf),end:node.expression.getEnd(),text:'simulationMath'});
        found.set(node.name.text,(found.get(node.name.text)??0)+1);
        return;
      }
      ts.forEachChild(node,walk);
    };
    walk(root);
    return edits.sort((a,b)=>a.start-b.start);
  }
  const edits=editsFor(sf);
  if(edits.length) {
    let pathToMath=relative(dirname(path),'src/engine/portableMath').replaceAll('\\','/');
    if(!pathToMath.startsWith('.'))pathToMath='./'+pathToMath;
    console.log('MATH_EDITS '+JSON.stringify({path,edits,importLine:"import { simulationMath } from '"+pathToMath+"';\n"}));
  }
}
scan('src');
console.log('MATH_COUNTS '+JSON.stringify(Object.fromEntries(found)));
const bytes=readFileSync('/tmp/banksim-portable-math.wasm');
const module=new WebAssembly.Module(bytes);
if(WebAssembly.Module.imports(module).length) throw Error('Unexpected WASM host imports: '+JSON.stringify(WebAssembly.Module.imports(module)));
console.log('MATH_WASM '+bytes.toString('base64'));
