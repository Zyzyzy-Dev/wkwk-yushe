// 执行真实宿主保存核验闭包：未安装柏宝箱时，导入分组的 JSON 对象键序不影响保存结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const host = fs.readFileSync(new URL('../src/host/host.js', import.meta.url), 'utf8');
const start = host.indexOf('  const select = data => ({', host.indexOf('async function installNativeGroupControls()'));
const end = host.indexOf('  const start = () => { nativeGroupController', start);
assert.ok(start >= 0 && end > start);
const factory = new Function('extensions', 'openai', 'script', 'readSnapshotPersistence', 'setTimeout', host.slice(start, end) + ';return saveSettingsChecked;');
const reorder = value => Array.isArray(value) ? value.map(reorder) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, reorder(value[key])])) : value;
function fixture() {
    return { extension_settings: { regex: [{id:'r1',scriptName:'正则',disabled:false,findRegex:'x'}] },
        oai_settings: { extensions: { baibaiToolkit: { presetPromptGroups: { groups: [
            { id:'g1',name:'导入组',enabled:true,collapsed:false },
            { id:'g2',name:'另一组',enabled:false,collapsed:true },
        ], prompts: {a:{groupId:'g1',order:0},b:{groupId:'g2',order:1}} } } } } };
}
function save(data, transform = reorder, asString = true) {
    let persisted, saves = 0;
    const checked = factory({extension_settings:data.extension_settings},{oai_settings:data.oai_settings},
        {saveSettings:async()=>{saves++;persisted=transform(JSON.parse(JSON.stringify(data)));}},
        async()=>({settings:asString?JSON.stringify(persisted):persisted}),setTimeout);
    return {checked, saves:()=>saves};
}
for (const asString of [true,false]) test(`无柏宝箱，分组字段键序改变仍确认保存：settings ${asString?'string':'object'}`, async()=>{
    const data=fixture(), original=structuredClone(data);
    assert.equal(data.extension_settings.baiBaiToolkit,undefined);
    assert.notEqual(JSON.stringify(data),JSON.stringify(reorder(data)));
    const run=save(data,reorder,asString);await run.checked();assert.equal(run.saves(),1);assert.deepEqual(data,original);
});
test('柏宝箱设置缓存、偏好和未知嵌套字段的键序也不影响核验',async()=>{
    const data=fixture();data.extension_settings.baiBaiToolkit={regexListGroups:{version:1,scopes:{global:{groups:[{name:'正则组',id:'rg'}],scripts:{r1:{order:0,groupId:'rg'}}}}}};
    data.extension_settings.preset_compare_native_groups={regex:true,preset:true};
    data.oai_settings.extensions.baibaiToolkit.extra={z:1,a:{y:2,b:3}};
    await save(data).checked();
});
for(const [name,mutate] of [
    ['折叠未保存',d=>d.oai_settings.extensions.baibaiToolkit.presetPromptGroups.groups[0].collapsed=true],
    ['分组数组被重排',d=>d.oai_settings.extensions.baibaiToolkit.presetPromptGroups.groups.reverse()],
    ['成员归属丢失',d=>delete d.oai_settings.extensions.baibaiToolkit.presetPromptGroups.prompts.a],
    ['正则开关未保存',d=>d.extension_settings.regex[0].disabled=true],
    ['预设分组缺失',d=>delete d.oai_settings.extensions.baibaiToolkit],
]) test(`真实差异仍拒绝：${name}`,async()=>{
    await assert.rejects(save(fixture(),d=>{mutate(d);return reorder(d)}).checked(),/未确认分组设置已保存/);
});

// 只缩短核验等待，不更改读写结果；独立计数确保重试不会重复写整份设置。
function preferenceFixture(kind,{read,write}={}){
    const data=fixture();data.extension_settings.preset_compare_native_groups={preset:false,regex:false};
    let writes=0,reads=0,disk;
    const checked=factory({extension_settings:data.extension_settings},{oai_settings:data.oai_settings},
        {saveSettings:async()=>{writes++;if(write)await write();disk=structuredClone(data);}},
        async(...args)=>{reads++;return read?read(structuredClone(disk),reads,args):{settings:disk};},fn=>setTimeout(fn,0));
    return {checked:()=>checked({preferenceKind:kind}),strict:()=>checked(),data,counts:()=>({writes,reads})};
}
for(const kind of ['preset','regex']){
    test(`${kind} 开关不核验柏宝箱并行变化的无关字段`,async()=>{
        const f=preferenceFixture(kind,{read:d=>{d.oai_settings.extensions.baibaiToolkit.extra='并行缓存更新';d.extension_settings.regex=[];d.extension_settings.preset_compare_native_groups[kind==='preset'?'regex':'preset']=true;return {settings:d};}});
        await f.checked();assert.deepEqual(f.counts(),{writes:1,reads:1});
    });
    test(`${kind} 延迟保存只重读，旧值不能立即触发回滚`,async()=>{
        const f=preferenceFixture(kind,{read:(d,n)=>{if(n<3)d.extension_settings.preset_compare_native_groups[kind]=true;return {settings:d};}});
        await f.checked();assert.deepEqual(f.counts(),{writes:1,reads:3});
    });
    test(`${kind} 始终未保存的自身开关仍然失败`,async()=>{
        const f=preferenceFixture(kind,{read:d=>{delete d.extension_settings.preset_compare_native_groups;return {settings:d};}});
        await assert.rejects(f.checked(),e=>/未确认分组设置/.test(e.message)&&!e.nativeGroupSaveUnverified);assert.deepEqual(f.counts(),{writes:1,reads:4});
    });
    for(const [name,read] of [
        ['abort',()=>{throw new DOMException('signal is aborted without reason','AbortError');}],
        ['network',()=>{throw new TypeError('Failed to fetch');}],
        ['partial',d=>({settings:d,bootstrap:{partial:true}})],
        ['malformed',()=>({settings:'{invalid'})],
        ['empty',()=>({settings:{}})],
        ['array',()=>({settings:{extension_settings:[]}})],
    ])test(`${kind} 回读 ${name} 标记为未核验而非写入失败`,async()=>{
        const f=preferenceFixture(kind,{read});await assert.rejects(f.checked(),e=>e.nativeGroupSaveUnverified===true&&/当前页面保留/.test(e.message));assert.deepEqual(f.counts(),{writes:1,reads:1});
    });
    test(`${kind} 写入拒绝不伪装成核验警告`,async()=>{
        const error=new Error('write failed'),f=preferenceFixture(kind,{write:()=>{throw error;}});
        await assert.rejects(f.checked(),e=>e===error&&!e.nativeGroupSaveUnverified);assert.deepEqual(f.counts(),{writes:1,reads:0});
    });
}
test('普通分组操作仍严格核验，回读失败不能降级为开关警告',async()=>{
    const error=new DOMException('aborted','AbortError'),f=preferenceFixture('regex',{read:()=>{throw error;}});
    await assert.rejects(f.strict(),e=>e===error&&!e.nativeGroupSaveUnverified);
});

test('预设字段已由宿主保存时只读回一次，不再重复上传整份设置', async () => {
    const data = fixture();
    let writes = 0, reads = 0;
    const checked = factory({ extension_settings: data.extension_settings }, { oai_settings: data.oai_settings },
        { saveSettings: async () => { writes++; } },
        async () => { reads++; return { settings: structuredClone(data) }; }, setTimeout);
    await checked({ settingsAlreadySaved: true });
    assert.deepEqual({ writes, reads }, { writes: 0, reads: 1 });
});

test('省去重复上传后仍严格拒绝未落盘的预设字段和读取错误', async () => {
    const data = fixture();
    for (const read of [
        async () => { const disk = structuredClone(data); disk.oai_settings.extensions.baibaiToolkit.presetPromptGroups.groups[0].enabled = false; return { settings: disk }; },
        async () => { throw Error('断开连接'); },
    ]) {
        const checked = factory({ extension_settings: data.extension_settings }, { oai_settings: data.oai_settings },
            { saveSettings: async () => { throw Error('不应重复上传'); } }, read, setTimeout);
        await assert.rejects(checked({ settingsAlreadySaved: true }), /未确认分组设置已保存|断开连接/);
    }
});
