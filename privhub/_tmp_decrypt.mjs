import { createDecipheriv } from 'node:crypto'
import { readFileSync } from 'node:fs'
const b=readFileSync('data/fileindex.json')
const key=readFileSync('data/secret.key')
console.log('key len',key.length,'head',b.subarray(0,8).toString('latin1'))
const iv=b.subarray(8,20)
const ct=b.subarray(20)
const d=createDecipheriv('aes-256-gcm',key,iv)
d.setAuthTag(ct.subarray(ct.length-16))
const out=Buffer.concat([d.update(ct.subarray(0,ct.length-16)),d.final()])
const j=JSON.parse(out.toString())
const hit=j.entries.filter(e=>JSON.stringify(e).includes('00-总览'))
console.log(JSON.stringify(hit,null,2))
