import test from 'node:test'
import assert from 'node:assert/strict'
import {blankStore,createTokenizer,recall,remember} from '../lib/core.mjs'
const tokenize=createTokenizer('前端\n选择\n队友\n新版\n登录\n系统\n合并\n部署\n验证\n数据库\n索引\n检查\n备份\n恢复\n完成\n设置\n蓝色\n')
function fixture(){
 const store=blankStore(),now=Date.now()
 const save=(text,key,projectId='app',extra={})=>remember(store,{text,kind:'state',subject:'world',scope:'project',projectId,factKey:key,...extra},{tokenize,now}).memory
 const ui=save('前端UI选择蓝色。','app.ui')
 const backend=save('队友新版登录系统已合并部署，SMTP验证完成。','app.backend')
 const other=save('前端UI选择绿色。','app.ui','other')
 return {store,now,save,ui,backend,other}
}
const run=(f,q,projectId='app')=>recall(f.store,q,f.now,{policy:{maxItems:6,maxChars:5000,stableMax:6}},tokenize,undefined,{projectId}).selected.map(x=>x.m.id)
test('two independent questions retrieve both answers within six without lowering the threshold',()=>{
 const f=fixture(),ids=run(f,'前端UI选择什么，队友新版登录系统合并部署以及SMTP验证完成了吗？')
 assert.ok(ids.includes(f.ui.id));assert.ok(ids.includes(f.backend.id));assert.ok(!ids.includes(f.other.id))
 assert.ok(run(f,'前端UI选择什么；队友新版登录系统合并部署以及SMTP验证完成了吗？').includes(f.ui.id))
})
test('one shared generic clue in a short clause does not boost an unrelated record',()=>{
 const f=fixture(),weak=f.save('设置只保留蓝色。','app.settings')
 f.save('数据库索引检查备份恢复完成。','app.database')
 assert.ok(!run(f,'设置可以吗，数据库索引检查备份恢复完成了吗？').includes(weak.id))
 assert.deepEqual(run(f,'我最爱的动物是什么，我的生日具体几月几号？'),[])
 assert.deepEqual(run(f,'前端UI选择什么，队友新版登录系统合并部署了吗？',null),[])
})
test('compound scoring keeps superseded and unreviewed records excluded',()=>{
 const f=fixture(),old=f.ui
 f.save('前端UI选择紫色。','app.ui')
 const pending=f.save('前端UI选择白色。','app.pending');pending.needsReview=true
 const ids=run(f,'前端UI选择什么，队友新版登录系统合并部署以及SMTP验证完成了吗？')
 assert.ok(!ids.includes(old.id));assert.ok(!ids.includes(pending.id))
})
test('a date-only preamble cannot boost an unrelated age fact',()=>{
 const f=fixture(),age=f.save('用户在2026年11月5日自述20岁。','user.age',undefined,{scope:'global',subject:'user',kind:'fact'})
 const ids=run(f,'2026年11月9日16点23分时，前端UI选择与队友新版登录系统合并部署验证是什么状态？')
 assert.ok(!ids.includes(age.id))
})
