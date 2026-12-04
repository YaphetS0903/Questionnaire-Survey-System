import ExcelJS from 'exceljs';
import { DomainError } from '../shared/survey.js';
export interface ImportedEmployee {employeeNo:string;name:string;department:string;position:string;joinedAt:string;}
export interface ImportPreview {employees:ImportedEmployee[];headerRow:number;sheetName:string;issues:string[];departments:number;}
export async function parseRoster(buffer:Buffer):Promise<ImportPreview>{
  const book=new ExcelJS.Workbook();
  try{await book.xlsx.load(buffer as any,{ignoreNodes:['dimension']});}catch{throw new DomainError('无法读取Excel文件，请上传有效的.xlsx花名册');}
  const sheet=book.getWorksheet('员工花名册')??book.worksheets[0];if(!sheet)throw new DomainError('Excel没有可读取的工作表');
  let headerRow=0;let cols:Record<string,number>={};
  sheet.eachRow((row,n)=>{if(headerRow||n>15)return;const fields:Record<string,number>={};row.eachCell((cell,c)=>{fields[cell.text.trim()]=c;});if((fields['员工号']||fields['工号']||fields['员工编号'])&&fields['姓名']&&(fields['部门']||fields['部门名称'])){headerRow=n;cols=fields;}});
  if(!headerRow)throw new DomainError('未找到“员工号/工号、姓名、部门”表头，请检查前15行');
  const index={employeeNo:cols['员工号']||cols['工号']||cols['员工编号'],name:cols['姓名'],department:cols['部门全路径']||cols['部门']||cols['部门名称'],position:cols['岗位']||cols['岗位/工种']||cols['职务'],joinedAt:cols['入职日期']};
  const employees:ImportedEmployee[]=[],issues:string[]=[],seen=new Set<string>();
  sheet.eachRow((row,n)=>{
    if(n<=headerRow)return;
    const text=(c:number)=>c?row.getCell(c).text.trim():'';
    const employeeNo=text(index.employeeNo),name=text(index.name),department=text(index.department);
    if(!employeeNo&&!name&&!department)return;
    if(!employeeNo||!name||!department){issues.push(`第${n}行：工号、姓名和部门不能为空`);return;}
    if(seen.has(employeeNo)){issues.push(`第${n}行：工号与前面的记录重复`);return;}
    if(employeeNo.length>80||name.length>100||department.length>500){issues.push(`第${n}行：基础字段过长`);return;}
    seen.add(employeeNo);
    const date=index.joinedAt?row.getCell(index.joinedAt).value:null;
    const joinedAt=date instanceof Date?date.toISOString().slice(0,10):text(index.joinedAt).replace(/[./]/g,'-').slice(0,10);
    employees.push({employeeNo,name,department,position:text(index.position),joinedAt});
  });
  if(!employees.length)throw new DomainError('没有找到有效员工记录');
  if(employees.length>20000)throw new DomainError('单次最多导入20000名员工');
  return {employees,issues,headerRow,sheetName:sheet.name,departments:new Set(employees.map(e=>e.department)).size};
}
