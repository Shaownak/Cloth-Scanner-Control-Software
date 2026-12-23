import test from 'node:test';
import assert from 'node:assert/strict';
import {parseInspections,parseJSON,normalizeStatus} from '../shared/protocol.js';
test('numeric vision codes match the three requested tower outputs',()=>{
  assert.deepEqual([0,1,2].map(normalizeStatus),['good','repairable','defected']);
  assert.equal(parseJSON('\uFEFF{"cloth_id":" A ","status":0}')[0].cloth_id,'A');
  assert.equal(parseInspections({cloths:[{cloth_id:'1',status:2},{cloth_id:'2',status:'non-defected'}]})[1].status_code,0);
});
test('invalid JSON and unsafe categories never become good results',()=>{
  for(const value of [3,4,-1,null,undefined,'',true,false,{},[],'unknown','2.0'])assert.throws(()=>normalizeStatus(value));
  for(const input of [null,[],{cloth_id:'x'}, {cloth_id:'x',status:0,confidence:1.1},{cloth_id:'x',status:0,schema_version:2},{cloth_id:'x',status:0,defects:{}},{cloth_id:'',status:0}])assert.throws(()=>parseInspections(input));
  assert.throws(()=>parseJSON('{bad json}'));
  assert.throws(()=>parseInspections({cloths:[{cloth_id:'valid',status:0},{cloth_id:'invalid',status:99}]}));
  assert.throws(()=>parseJSON(' '.repeat(262145)));
  assert.throws(()=>parseInspections({schema_version:2,cloths:[{cloth_id:'x',status:0}]}));
});
test('a status that disagrees with its verdict_code is rejected',()=>{
  for(const [status,verdict_code] of [[0,0],['repairable',1],['defected',2]])assert.equal(parseInspections({cloth_id:'x',status,verdict_code})[0].status_code,verdict_code);
  // The previous numbering sent good as 2, repairable as 3 and defected as 1.
  for(const [status,verdict_code] of [[2,0],[3,1],[1,2],['good',3],['good',null]])assert.throws(()=>parseInspections({cloth_id:'x',status,verdict_code}));
});
