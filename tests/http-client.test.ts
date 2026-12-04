import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeQuestion } from '../src/client/Editor.js';
import { validateDraft } from '../src/shared/survey.js';

test('普通HTTP页面没有randomUUID时仍可创建题目和重复明细',()=>{
 const original=Object.getOwnPropertyDescriptor(globalThis,'crypto')!;
 const getRandomValues=globalThis.crypto.getRandomValues.bind(globalThis.crypto);
 Object.defineProperty(globalThis,'crypto',{configurable:true,value:{getRandomValues}});
 try{
  const question=makeQuestion('short_text'),group=makeQuestion('repeater');
  assert.equal(new Set([question.id,group.id,group.fields![0].id]).size,3);
  const draft=validateDraft({title:'HTTP环境创建问卷',description:'',mode:'named',questions:[question,group],requiresSignature:false,consentText:''});
  assert.equal(draft.questions.length,2);assert.equal(draft.questions[1].fields!.length,1);
 }finally{Object.defineProperty(globalThis,'crypto',original);}
});
