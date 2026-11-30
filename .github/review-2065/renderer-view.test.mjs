import assert from 'node:assert/strict';
import { test } from 'node:test';
import { revealOriginalMessage } from './renderer-view.mjs';

async function observed(hitKind) {
  const message = { contains: candidate => [parent,ancestor].includes(candidate) };
  const parent = { outerHTML:'<span>native nonce</span>', contains: candidate => candidate === parent, closest: selector => selector === '[data-mid]' ? message : null, scrollIntoView() {} };
  const ancestor = { contains: candidate => candidate === parent };
  const modal = { contains: () => false };
  const text = { textContent:'native nonce',parentElement:parent };
  const document = {body:{},querySelectorAll:()=>[],querySelector:()=>null,
    createTreeWalker:()=>{let read=false;return {nextNode(){if(read)return null;read=true;return text;}};},
    createRange:()=>({setStart(){},setEnd(){},getBoundingClientRect:()=>({x:10,y:20,width:60,height:20})}),
    elementFromPoint:()=>hitKind==='ancestor'?ancestor:modal};
  return revealOriginalMessage(async()=>({}),async expression=>new Function('document','NodeFilter','getComputedStyle','return '+expression)(document,{SHOW_TEXT:4},()=>({visibility:'visible',display:'inline'})),'nonce',1);
}
test('visible text remains visible when pointer-events sends the hit to its message ancestor', async()=>assert.equal((await observed('ancestor')).visible,true));
test('a different overlay still masks the original text', async()=>assert.equal((await observed('modal')).visible,false));
