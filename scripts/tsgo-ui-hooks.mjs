import {registerHooks} from 'node:module';
import {transformSync} from 'esbuild';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const compiled=process.env.TSGO_UI_COMPILED;
if(!compiled)throw new Error('Missing compiled test root');
registerHooks({
 resolve(specifier,context,next){
  if(specifier==='@/lib/monacoWorkerEntry?worker&inline')return {url:'data:text/javascript,export default class {constructor(){throw new Error(%22Monaco worker is outside this DOM fixture%22)}}',shortCircuit:true};
  let path;
  if(specifier.startsWith('@/'))path=resolve(compiled,'src/renderer/src',specifier.slice(2));
  else if(specifier.startsWith('@shared/'))path=resolve(compiled,'src/shared',specifier.slice(8));
  else if(specifier.startsWith('.')&&context.parentURL?.startsWith('file:'))path=fileURLToPath(new URL(specifier,context.parentURL));
  if(path){
   if(path.endsWith('.css'))return {url:'data:text/javascript,export default {}',shortCircuit:true};
   for(const candidate of [path,path+'.ts',path+'.tsx',path+'.js',resolve(path,'index.ts'),resolve(path,'index.tsx'),resolve(path,'index.js')])if(existsSync(candidate)&&statSync(candidate).isFile())return {url:pathToFileURL(candidate).href,shortCircuit:true};
  }
  return next(specifier,context);
 },
 load(url,context,next){
  if(url.endsWith('.css'))return {format:'module',source:'export default {}',shortCircuit:true};
  if(url.startsWith('file:')&&/\.(ts|tsx)$/.test(url)){const filename=fileURLToPath(url);return {format:'module',source:transformSync(readFileSync(filename,'utf8'),{loader:filename.endsWith('.tsx')?'tsx':'ts',format:'esm',jsx:'automatic',sourcefile:filename}).code,shortCircuit:true};}
  if(url.startsWith(pathToFileURL(compiled).href+'/')&&url.endsWith('.json'))return {format:'module',source:'export default '+readFileSync(fileURLToPath(url),'utf8'),shortCircuit:true};
  if(url.startsWith(pathToFileURL(compiled).href)&&url.endsWith('.js'))return {format:'module',source:readFileSync(fileURLToPath(url),'utf8'),shortCircuit:true};
  return next(url,context);
 }
});
