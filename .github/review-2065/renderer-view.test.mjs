import assert from 'node:assert/strict';
import { test } from 'node:test';
import { revealOriginalMessage } from './renderer-view.mjs';

async function observed(hitKind) {
  let layoutSettled = false;
  const message = { contains: candidate => [parent,ancestor].includes(candidate) };
  const parent = { outerHTML:'<span>native nonce</span>', contains: candidate => candidate === parent, closest: selector => selector === '[data-mid]' ? message : null, scrollIntoView() {} };
  const ancestor = { contains: candidate => candidate === parent };
  const modal = { contains: () => false };
  const text = { textContent:'native nonce',parentElement:parent };
  const document = {body:{},querySelectorAll:()=>[],querySelector:()=>null,
    createTreeWalker:()=>{let read=false;return {nextNode(){if(read)return null;read=true;return text;}};},
    createRange:()=>({setStart(){},setEnd(){},getBoundingClientRect:()=>({x:10,y:20,width:60,height:20})}),
    elementFromPoint:()=>hitKind==='ancestor'||(hitKind==='settling'&&layoutSettled)?ancestor:modal};
  const frame = callback => { layoutSettled = true; callback(); };
  return revealOriginalMessage(async()=>({}),async expression=>new Function('document','NodeFilter','getComputedStyle','requestAnimationFrame','return '+expression)(document,{SHOW_TEXT:4},()=>({visibility:'visible',display:'inline'}),frame),'nonce',1);
}
test('visible text remains visible when pointer-events sends the hit to its message ancestor', async()=>assert.equal((await observed('ancestor')).visible,true));
test('a different overlay still masks the original text', async()=>assert.equal((await observed('modal')).visible,false));
test('waits for the renderer to settle scrolling before testing the text hit', async()=>assert.equal((await observed('settling')).visible,true));
