'use strict';
const fs = require('fs');
const cp = require('child_process');
const path = require('path');
const indexPath = path.join(__dirname, 'index.js');
const source = fs.readFileSync(indexPath, 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
const checks = [];
function check(name, pass, detail = '') { checks.push({ name, pass: !!pass, detail }); }
const syntax = cp.spawnSync(process.execPath, ['--check', indexPath], { encoding: 'utf8' });
check('index.js syntax', syntax.status === 0, syntax.stderr.trim());
check('package.json parses', !!pkg && typeof pkg === 'object');
check('broadcast handler removed', !/names:\s*\['broadcast'|names:\s*\['broadcast',\s*'bc'/.test(source));
check('Auto AI cooldown is 2 seconds', source.includes('< 2000'));
check('group metadata cache wired into Baileys', source.includes('cachedGroupMetadata: async (jid) => getGroupMetadataCached(s, jid)'));
check('group metadata direct lookup centralized', (source.match(/\.groupMetadata\(/g) || []).length === 1);
check('atomic settings upsert', source.includes("col('settings').updateOne({ _id: id }, { $setOnInsert: initial }, { upsert: true })"));
check('atomic group upsert', source.includes("col('groups').updateOne({ _id: key }, { $setOnInsert: initial }, { upsert: true })"));
check('crash envelope inspection runs before normalization', source.indexOf('inspectMessageEnvelope(m.message)') < source.indexOf('const content = normalizeMessageContent(m.message)'));
check('burst containment threshold exists', source.includes('recent.length >= 20'));
check('scheduled task IDs safely stringified', source.includes('String(r._id).slice(0, 8)') && source.includes('String(r._id).startsWith(id)'));
check('fatal uncaught exception policy', source.includes('FATAL uncaughtException; stopping process'));
const match = source.match(/function inspectMessageEnvelope\(root\) \{[\s\S]*?\n\}/);
if (match) {
  try {
    const inspect = new Function('Buffer', `${match[0]}; return inspectMessageEnvelope;`)(Buffer);
    check('normal message envelope accepted', inspect({ conversation: 'hello' }).suspicious === false);
    let deep = { leaf: true }; for (let i = 0; i < 18; i++) deep = { next: deep };
    check('excessive nesting detected', inspect(deep).suspicious === true);
    const wide = {}; for (let i = 0; i < 260; i++) wide['f' + i] = true;
    check('excessive fields detected', inspect(wide).suspicious === true);
  } catch (e) { check('structural guard self-test', false, e.message); }
} else check('structural guard function found', false);
for (const item of checks) console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.detail ? ' — ' + item.detail : ''}`);
console.log(`\n${checks.filter(x => x.pass).length}/${checks.length} checks passed.`);
if (checks.some(x => !x.pass)) process.exit(1);
