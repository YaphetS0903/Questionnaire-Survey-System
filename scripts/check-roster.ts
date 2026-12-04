import { readFile } from 'node:fs/promises';
import { parseRoster } from '../src/server/importer.js';
const file=process.env.ROSTER_XLSX;if(!file)throw new Error('请通过ROSTER_XLSX指定用户花名册路径');
const p=await parseRoster(await readFile(file));
console.log(JSON.stringify({count:p.employees.length,uniqueEmployeeNumbers:new Set(p.employees.map(e=>e.employeeNo)).size,departments:p.departments,headerRow:p.headerRow,issues:p.issues.length}));
if(p.employees.length!==961||p.issues.length)process.exitCode=1;
