import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { deleteLocalLedger, fetchSettings, fetchLocalAccounts, renameLocalLedger, saveLocalAccountEntry, saveLocalLedgerProfile, setLocalAccountEntryCleared } from '../api/client';
import { normalizeDateInput, todayIso } from '../utils/date';
const financialYearStartIso=()=>{const now=new Date(),year=now.getMonth()>=3?now.getFullYear():now.getFullYear()-1;return year+'-04-01';};
const blank=()=>({entry_date:todayIso(),account_name:'',details:'',remarks:'',dr_amount:'',cr_amount:'',credit_days:''});
const emptyProfile=()=>({address_details:'',phone_number:'',gst_number:''});
const safe=(v)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));
const uppercaseDetails=(value)=>String(value??'').toUpperCase();
const capitalizeFirstLetter=(value)=>String(value||'').replace(/[A-Za-z]/,letter=>letter.toUpperCase());
const LEDGER_PAGE_SIZE=100;
const ledgerAmountFormatter=new Intl.NumberFormat('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
const formatLedgerAmount=(value)=>ledgerAmountFormatter.format(Number(value||0));
const ledgerEntryType=(row)=>Number(row?.balance||0)<0?'CR':'DR';
const formatLedgerDate=(value)=>{const [year,month,day]=String(value||'').slice(0,10).split('-');return year&&month&&day?(String(day).padStart(2,'0')+'-'+String(month).padStart(2,'0')+'-'+year):'-';};
export default function LocalAccountsView(){
 const[scope,setScope]=useState('LOCAL'),[from,setFrom]=useState(financialYearStartIso()),[to,setTo]=useState(todayIso()),[data,setData]=useState({rows:[],ledgers:[]});
 const[selected,setSelected]=useState(''),[form,setForm]=useState(blank),[editId,setEditId]=useState(null),[profile,setProfile]=useState(emptyProfile),[profileEdit,setProfileEdit]=useState(false),[nameEdit,setNameEdit]=useState(false),[ledgerName,setLedgerName]=useState(''),[message,setMessage]=useState(''),[error,setError]=useState('');
 const[suggestionsOpen,setSuggestionsOpen]=useState(false),[suggestionIndex,setSuggestionIndex]=useState(0);
 const skipNextLedgerAutoScrollRef=useRef(false);
 const [ledgerPage,setLedgerPage]=useState(null);
 const [isSavingEntry,setIsSavingEntry]=useState(false);
 const savingEntryRef=useRef(false);
 const duplicateDialogRef=useRef(null);
 const duplicatePostingRef=useRef(null);
 const deleteDialogRef = useRef(null);
 const deletingLedgerRef = useRef(false);
 const [deleteTarget, setDeleteTarget] = useState(null);
 const [deleteName, setDeleteName] = useState('');
 const [deleteError, setDeleteError] = useState('');
 const [isDeletingLedger, setIsDeletingLedger] = useState(false);
 const loadRequestRef=useRef(0);
 const scopeRef=useRef(scope);scopeRef.current=scope;
 async function load(range={}){const request=++loadRequestRef.current;setError('');try{const result=await fetchLocalAccounts({scope,from:range.from||from,to:range.to||to,_:Date.now()});if(request===loadRequestRef.current&&scopeRef.current===scope){setLedgerPage(null);setData(result);}}catch(e){if(request===loadRequestRef.current&&scopeRef.current===scope)setError(e.response?.data?.error||'Unable to load accounts.');}}
 useEffect(()=>{load();},[scope]);
 const currentLedger=useMemo(()=>data.ledgers.find(l=>l.name===selected)||null,[data.ledgers,selected]);
 const ledgerSearchIndex=useMemo(()=>data.ledgers.map(ledger=>({ledger,key:String(ledger.name).toLocaleLowerCase()})),[data.ledgers]);
 const accountSuggestions=useMemo(()=>{const q=form.account_name.trim().toLocaleLowerCase();if(!q)return [];const matches=[];for(const item of ledgerSearchIndex){if(item.key.includes(q))matches.push(item.ledger);if(matches.length===10)break;}return matches;},[ledgerSearchIndex,form.account_name]);
 useEffect(()=>{setProfile(currentLedger?{address_details:currentLedger.address_details||'',phone_number:currentLedger.phone_number||'',gst_number:currentLedger.gst_number||''}:emptyProfile());setProfileEdit(false);setNameEdit(false);setLedgerName(selected);},[currentLedger,selected]);
 const rows=useMemo(()=>{
  const byName=new Map(data.ledgers.map(ledger=>[ledger.name,ledger]));
  const periodNet=new Map();
  for(const row of data.rows)periodNet.set(row.account_name,(periodNet.get(row.account_name)||0)+Number(row.dr_amount||0)-Number(row.cr_amount||0));
  const periodRows=selected?data.rows.filter(row=>row.account_name===selected):data.rows;
  const names=selected?[selected]:data.ledgers.map(ledger=>ledger.name);
  const openings=names.map(name=>{const opening=Number(byName.get(name)?.balance||0)-(periodNet.get(name)||0);if(Math.abs(opening)<0.005)return null;return{id:`opening-${scope}-${name}-${from}`,entry_date:from,account_name:name,details:'Opening Balance B/F',remarks:'Previous Financial Year Closing',dr_amount:opening>0?opening:0,cr_amount:opening<0?Math.abs(opening):0,balance:opening,is_opening:true};}).filter(Boolean);
  return [...openings,...periodRows].sort((a,b)=>String(a.entry_date).localeCompare(String(b.entry_date))||(a.is_opening?-1:b.is_opening?1:Number(a.id)-Number(b.id)));
 },[data.ledgers,data.rows,from,scope,selected]);
 const pageCount=Math.max(1,Math.ceil(rows.length/LEDGER_PAGE_SIZE));
 const currentPage=ledgerPage===null?pageCount-1:Math.min(ledgerPage,pageCount-1);
 const visibleRows=useMemo(()=>rows.slice(currentPage*LEDGER_PAGE_SIZE,(currentPage+1)*LEDGER_PAGE_SIZE),[rows,currentPage]);
 useEffect(()=>{setLedgerPage(null);},[selected,scope,from]);
 const totals=useMemo(()=>rows.reduce((a,r)=>({dr:a.dr+Number(r.dr_amount||0),cr:a.cr+Number(r.cr_amount||0)}),{dr:0,cr:0}),[rows]),balance=totals.dr-totals.cr;
 useEffect(()=>{
  if(skipNextLedgerAutoScrollRef.current){skipNextLedgerAutoScrollRef.current=false;return;}
  if(!rows.length)return;
  const frame=window.requestAnimationFrame(()=>{const tableScroll=document.getElementById('local-ledger-table-scroll');if(tableScroll)tableScroll.scrollTop=tableScroll.scrollHeight;});
  return()=>window.cancelAnimationFrame(frame);
 },[rows,selected,scope,currentPage]);
 function changeScope(nextScope){if(nextScope===scope)return;setScope(nextScope);setSelected('');setForm(f=>({...blank(),entry_date:f.entry_date}));setEditId(null);setSuggestionsOpen(false);setSuggestionIndex(0);setMessage('');setError('');}
 const update=(k,v)=>setForm(f=>({...f,[k]:v}));
 function handleEntryDate(value){const year=Number(String(value).slice(0,4));if(!value||(year>=2000&&year<=2099))update('entry_date',value);}
 function chooseAccount(ledger){setForm(f=>({...f,account_name:String(ledger.name).toUpperCase()}));setSelected(String(ledger.name).toUpperCase());setProfile({address_details:ledger.address_details||'',phone_number:ledger.phone_number||'',gst_number:ledger.gst_number||''});setSuggestionsOpen(false);setSuggestionIndex(0);window.setTimeout(()=>document.getElementById('local-entry-details')?.focus(),0);}
 function handleNameChange(value){const upperValue=value.toUpperCase();update('account_name',upperValue);setSuggestionsOpen(upperValue.trim().length>=1);setSuggestionIndex(0);}
 function handleNameKeyDown(e){if(!suggestionsOpen||!accountSuggestions.length)return;if(e.key==='ArrowDown'){e.preventDefault();setSuggestionIndex(i=>(i+1)%accountSuggestions.length);}else if(e.key==='ArrowUp'){e.preventDefault();setSuggestionIndex(i=>(i-1+accountSuggestions.length)%accountSuggestions.length);}else if(e.key==='Enter'){e.preventDefault();chooseAccount(accountSuggestions[suggestionIndex]||accountSuggestions[0]);}else if(e.key==='Escape'){setSuggestionsOpen(false);}}
 useEffect(()=>{
  const moveLikeTab=(e)=>{
   if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!['Enter','ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return;
   const entryGrid=e.target.closest?.('.local-entry-grid');
   if(!entryGrid)return;
   if(e.key==='Enter'&&e.target.tagName!=='INPUT')return;
   if(e.key==='Enter'&&e.target.dataset.submitOnEnter==='true'){
    e.preventDefault();
    entryGrid.requestSubmit();
    return;
   }
   const controls=Array.from(entryGrid.querySelectorAll('input, button')).filter(control=>!control.disabled&&control.tabIndex!==-1&&control.offsetParent!==null&&!control.closest('.local-account-suggestions'));
   const currentIndex=controls.indexOf(e.target);
   if(currentIndex===-1)return;
   const direction=e.key==='Enter'||e.key==='ArrowRight'||e.key==='ArrowDown'?1:-1,nextControl=controls[currentIndex+direction];
   if(!nextControl)return;
   e.preventDefault();nextControl.focus();
   if(typeof nextControl.select==='function'&&nextControl.tagName==='INPUT'&&nextControl.type!=='date')nextControl.select();
  };
  document.addEventListener('keydown',moveLikeTab);
  return()=>document.removeEventListener('keydown',moveLikeTab);
 },[]);
 function startAdd(){setEditId(null);setForm({...blank(),account_name:selected});document.querySelector('.local-entry-grid')?.scrollIntoView({behavior:'smooth',block:'center'});}
 function submit(e){
  e.preventDefault();
  void saveEntry(form);
 }
 async function saveEntry(posting,allowDuplicate=false){
  if(savingEntryRef.current)return;
  savingEntryRef.current=true;setIsSavingEntry(true);setError('');setMessage('');
  try{
   const savedDate=normalizeDateInput(posting.entry_date,'');
   const payload={...posting,entry_date:savedDate,account_scope:scope};
   if(allowDuplicate)payload.allow_duplicate=true;
   await saveLocalAccountEntry(payload,editId);
   window.dispatchEvent(new Event('badizo-local-diary-updated'));
   if(scopeRef.current!==scope)return;
   const nextFrom=savedDate&&savedDate<from?savedDate:from,nextTo=savedDate&&savedDate>to?savedDate:to;
   if(nextFrom!==from)setFrom(nextFrom);if(nextTo!==to)setTo(nextTo);
   setMessage(Number(posting.credit_days)>0?'Bill saved with Payment Diary reminder.':editId?'Entry updated.':'Entry added to ledger.');
   const nextAccountName = editId ? '' : posting.account_name.trim();
   setForm({ ...blank(), account_name: nextAccountName });
   setEditId(null);setSuggestionsOpen(false);setSuggestionIndex(0);
   const nextFieldId = nextAccountName ? 'local-entry-details' : 'local-account-name-input';
   window.setTimeout(()=>document.getElementById(nextFieldId)?.focus(),0);
   void load({from:nextFrom,to:nextTo});
  }catch(x){
   if(scopeRef.current!==scope)return;
   if(x.response?.status===409&&x.response.data?.code==='DUPLICATE_LOCAL_POSTING'){
    const dialog=duplicateDialogRef.current;
    if(!dialog)return;
    setSuggestionsOpen(false);
    duplicatePostingRef.current={posting,scope};
    dialog.returnValue='';
    dialog.showModal();
   }else setError(x.response?.data?.error||'Unable to save entry.');
  }
  finally{savingEntryRef.current=false;setIsSavingEntry(false);}
 }

 function handleDuplicateClose(event){
  const pending=duplicatePostingRef.current;
  duplicatePostingRef.current=null;
  if(!pending||pending.scope!==scope)return;
  if(event.currentTarget.returnValue==='continue'){
   void saveEntry(pending.posting,true);
   return;
  }
  setForm(f=>({...blank(),entry_date:f.entry_date,account_name:f.account_name}));
  document.getElementById('local-entry-details')?.focus();
 }

 const edit=useCallback(function edit(r){setEditId(r.id);setForm({entry_date:normalizeDateInput(r.entry_date,''),account_name:r.account_name,details:uppercaseDetails(r.details),remarks:r.remarks||'',dr_amount:Number(r.dr_amount)||'',cr_amount:Number(r.cr_amount)||'',credit_days:r.diary_credit_days==null?'':String(r.diary_credit_days)});document.querySelector('.local-entry-grid')?.scrollIntoView({behavior:'smooth',block:'center'});},[]);
 async function saveProfile(){setError('');try{await saveLocalLedgerProfile({...profile,account_scope:scope,account_name:selected});setMessage('Ledger heading details saved.');setProfileEdit(false);await load();}catch(x){setError(x.response?.data?.error||'Unable to save ledger details.');}}
 async function saveLedgerName(){const nextName=ledgerName.trim().toUpperCase();setError('');setMessage('');if(!nextName){setError('Ledger name is required.');return;}try{const result=await renameLocalLedger({account_scope:scope,old_name:selected,new_name:nextName});setSelected(result.name);setForm(f=>({...f,account_name:f.account_name===selected?result.name:f.account_name}));setNameEdit(false);setMessage('Ledger name updated.');await load();}catch(x){setError(x.response?.data?.error||'Unable to rename ledger.');}}
 function removeLedger() {
  if (!selected || deletingLedgerRef.current) return;
  setDeleteTarget({ name: selected, scope });
  setDeleteName('');
  setDeleteError('');
  deleteDialogRef.current.showModal();
 }

 async function confirmLedgerDelete(event) {
  event.preventDefault();
  if (!deleteTarget || deletingLedgerRef.current) return;
  const { name, scope: targetScope } = deleteTarget;
  if (deleteName.trim().toUpperCase() !== name.trim().toUpperCase()) {
   setDeleteError('Ledger name did not match.');
   return;
  }
  deletingLedgerRef.current = true;
  setIsDeletingLedger(true);
  setDeleteError('');
  setError('');
  setMessage('');
  try {
   const result = await deleteLocalLedger({ account_scope: targetScope, account_name: name });
   deleteDialogRef.current?.close();
   setSelected('');
   setEditId(null);
   setNameEdit(false);
   setForm(blank());
   setMessage(`${name} ledger deleted (${result.deleted_entries || 0} entries, ${result.deleted_diary_records || 0} Payment Diary records).`);
   await load();
  } catch (error) {
   setDeleteError(error.response?.data?.error || 'Unable to delete ledger.');
  } finally {
   deletingLedgerRef.current = false;
   setIsDeletingLedger(false);
  }
 }
 const toggleCleared=useCallback(async function toggleCleared(row){if(row.is_opening)return;const id=Number(row.id),next=!Boolean(Number(row.is_cleared));setError('');skipNextLedgerAutoScrollRef.current=true;setData(current=>({...current,rows:current.rows.map(item=>Number(item.id)===id?{...item,is_cleared:next?1:0}:item)}));try{await setLocalAccountEntryCleared(id,next);}catch(x){skipNextLedgerAutoScrollRef.current=true;setData(current=>({...current,rows:current.rows.map(item=>Number(item.id)===id?{...item,is_cleared:next?0:1}:item)}));setError(x.response?.data?.error||'Unable to update cleared status.');}},[]); function excel(){const heading=[['Ledger Name',selected||`${scope==='LOCAL'?'Local':'Non-Local'} Day Book`],['Address / Details',profile.address_details],['Phone',profile.phone_number],['GST Number',profile.gst_number],[],['Date','Name','Details','Remarks','DR','CR','Balance','DR/CR']];const body=rows.map(r=>[formatLedgerDate(r.entry_date),r.account_name,uppercaseDetails(r.details),capitalizeFirstLetter(r.remarks),Number(r.dr_amount),Number(r.cr_amount),Math.abs(Number(r.balance)),ledgerEntryType(r)]);const ws=XLSX.utils.aoa_to_sheet([...heading,...body,[],['TOTAL','','','',totals.dr,totals.cr,Math.abs(balance),balance>=0?'DR':'CR']]),wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,(selected||'Day Book').slice(0,31));XLSX.writeFile(wb,`${scope.toLowerCase()}_${selected||'day_book'}_${from}_${to}.xlsx`);}
 async function downloadLedgerPdf(){
  let shop;setError('');
  try{shop=await fetchSettings();}catch(err){setError('Unable to load shop heading. Please try again.');return;}
  const isLedgerLeaf=Boolean(selected),title=selected||`${scope==='LOCAL'?'Local':'Non-Local'} Day Book`,orientation=isLedgerLeaf?'portrait':'landscape';
  const doc=new jsPDF({orientation,unit:'mm',format:'a4'}),pageWidth=doc.internal.pageSize.getWidth();
  let headerY=12,headerX=8;
  const headerWidth=(pageWidth-24)/2;
  const addHeader=(text,size=9,bold=false)=>{
   if(!text)return;
   doc.setFont('helvetica',bold?'bold':'normal');doc.setFontSize(size);
   const lines=doc.splitTextToSize(String(text),headerWidth);
   doc.text(lines,headerX,headerY);
   headerY+=lines.length*size*.45+1;
  };
  addHeader(shop.shop_name,10);
  addHeader(shop.address);
  addHeader([shop.phone&&('Phone: '+shop.phone),shop.gst_number&&('GST: '+shop.gst_number)].filter(Boolean).join(' | '));
  const shopHeaderEnd=headerY;
  headerY=12;headerX=pageWidth/2+4;
  addHeader(title,10);
  addHeader(profile.address_details);
  addHeader([profile.phone_number&&('Ledger Phone: '+profile.phone_number),profile.gst_number&&('Ledger GST: '+profile.gst_number)].filter(Boolean).join(' | '));
  addHeader(formatLedgerDate(from)+' to '+formatLedgerDate(to));
  headerY=Math.max(shopHeaderEnd,headerY)+3;
  const head=[['Date',...(isLedgerLeaf?[]:['Name']),'Details','Remarks','DR','CR','Balance','DR/CR']];
  const body=rows.map(r=>[formatLedgerDate(r.entry_date),...(isLedgerLeaf?[]:[r.account_name]),uppercaseDetails(r.details)||'-',capitalizeFirstLetter(r.remarks)||'-',Number(r.dr_amount)?formatLedgerAmount(r.dr_amount):'-',Number(r.cr_amount)?formatLedgerAmount(r.cr_amount):'-',formatLedgerAmount(Math.abs(Number(r.balance))),ledgerEntryType(r)]);
  const amountStart=head[0].indexOf('DR');
  const columnStyles={0:{cellWidth:23},[amountStart]:{cellWidth:25,halign:'right'},[amountStart+1]:{cellWidth:25,halign:'right'},[amountStart+2]:{cellWidth:26,halign:'right'},[amountStart+3]:{cellWidth:15,halign:'center'}};
  if(!isLedgerLeaf)columnStyles[1]={cellWidth:42};
  autoTable(doc,{head,body,startY:headerY,theme:'grid',styles:{font:'helvetica',fontSize:isLedgerLeaf?8.5:8,cellPadding:1.6,overflow:'linebreak',lineColor:[70,70,70],lineWidth:.15},headStyles:{fillColor:[183,217,188],textColor:[16,47,27],fontStyle:'bold'},alternateRowStyles:{fillColor:[240,246,248]},columnStyles,margin:{top:12,right:8,bottom:12,left:8},showHead:'everyPage'});
  let y=(doc.lastAutoTable?.finalY||headerY)+6;if(y>doc.internal.pageSize.getHeight()-14){doc.addPage();y=14;}
  doc.setFont('helvetica','bold');doc.setFontSize(9);doc.text(`DR: ${formatLedgerAmount(totals.dr)}   CR: ${formatLedgerAmount(totals.cr)}   Balance: ${balance>=0?'+':'-'} ${formatLedgerAmount(Math.abs(balance))} ${balance>=0?'DR':'CR'}`,pageWidth-8,y,{align:'right'});
  const fileName=`${scope.toLowerCase()}_${selected||'day_book'}_${from}_${to}.pdf`.replace(/[^a-z0-9_.-]+/gi,'_');
  doc.setFont('helvetica','normal');doc.setFontSize(8);doc.setTextColor(80);
  for(let page=1;page<=doc.getNumberOfPages();page++){
   doc.setPage(page);
   doc.text('Page No. '+page,pageWidth-8,doc.internal.pageSize.getHeight()-5,{align:'right'});
  }
  doc.save(fileName);
 }
 async function printLedger(){
  let shop;setError('');
  try{shop=await fetchSettings();}catch(err){setError('Unable to load shop heading. Please try again.');return;}
  const isLedgerLeaf=Boolean(selected),title=selected||`${scope==='LOCAL'?'Local':'Non-Local'} Day Book`,orientation=isLedgerLeaf?'portrait':'landscape';
  const body=rows.map(r=>`<tr><td>${safe(formatLedgerDate(r.entry_date))}</td>${isLedgerLeaf?'':`<td>${safe(r.account_name)}</td>`}<td>${safe(uppercaseDetails(r.details||''))}</td><td>${safe(capitalizeFirstLetter(r.remarks||''))}</td><td>${Number(r.dr_amount)?safe(formatLedgerAmount(r.dr_amount)):''}</td><td>${Number(r.cr_amount)?safe(formatLedgerAmount(r.cr_amount)):''}</td><td>${safe(formatLedgerAmount(Math.abs(Number(r.balance))))}</td><td>${safe(ledgerEntryType(r))}</td></tr>`).join('');
  const printRoot=document.createElement('section'),printStyle=document.createElement('style');
  printRoot.className='local-ledger-print-root';
  printRoot.innerHTML=`<div class="ledger-preview-actions"><strong>Print Preview</strong><span><button type="button" data-action="print">Print</button><button type="button" data-action="close">Close</button></span></div><div class="ledger-report-heading"><div><h1>${safe(shop.shop_name||'')}</h1><div class="print-info">${safe(shop.address||'').replace(/\r?\n/g,'<br/>')}<br/>${safe([shop.phone&&('Phone: '+shop.phone),shop.gst_number&&('GST: '+shop.gst_number)].filter(Boolean).join(' | '))}</div></div><div><h1>${safe(title)}</h1><div class="print-info">${safe(profile.address_details||'')}<br/>Phone: ${safe(profile.phone_number||'-')} &nbsp; | &nbsp; GST: ${safe(profile.gst_number||'-')}<br/>${safe(formatLedgerDate(from))} to ${safe(formatLedgerDate(to))}</div></div></div><table><thead><tr><th>Date</th>${isLedgerLeaf?'':'<th>Name</th>'}<th>Details</th><th>Remarks</th><th>DR</th><th>CR</th><th>Balance</th><th>DR/CR</th></tr></thead><tbody>${body}</tbody></table><div class="print-totals"><span>DR: ${safe(formatLedgerAmount(totals.dr))}</span><span>CR: ${safe(formatLedgerAmount(totals.cr))}</span><span>Balance: ${balance>=0?'+':'-'} ${safe(formatLedgerAmount(Math.abs(balance)))} ${balance>=0?'DR':'CR'}</span></div>`;
  printStyle.textContent=`@media screen{.local-ledger-print-root{position:fixed;z-index:10000;inset:18px;background:#fff;color:#111;padding:70px 24px 24px;overflow:auto;font-family:Arial,sans-serif;box-shadow:0 0 0 9999px rgba(0,0,0,.55)}.local-ledger-print-root .ledger-preview-actions{position:fixed;z-index:10001;top:18px;left:18px;right:18px;height:52px;padding:8px 18px;display:flex;align-items:center;justify-content:space-between;background:#eef4f8;border-bottom:1px solid #aebdca}.local-ledger-print-root .ledger-preview-actions span{display:flex;gap:8px}.local-ledger-print-root .ledger-preview-actions button{padding:8px 18px;border:1px solid #718397;border-radius:5px;background:#fff;cursor:pointer;font-weight:700}.local-ledger-print-root .ledger-preview-actions button[data-action="print"]{background:#14733b;border-color:#14733b;color:#fff}.local-ledger-print-root h1{text-align:center}.local-ledger-print-root .print-info{text-align:center;line-height:1.45;margin-bottom:16px}.local-ledger-print-root table{width:100%;border-collapse:collapse;table-layout:fixed}.local-ledger-print-root th,.local-ledger-print-root td{border:1px solid #555;padding:6px;overflow-wrap:anywhere}.local-ledger-print-root th{background:#eee}.local-ledger-print-root .print-totals{display:flex;justify-content:flex-end;gap:24px;margin-top:16px;font-weight:bold}}@media print{@page{size:A4 ${orientation};margin:8mm}.local-ledger-print-root .ledger-preview-actions{display:none!important}body.printing-local-ledger>*{display:none!important}body.printing-local-ledger>.local-ledger-print-root{display:block!important}body.printing-local-ledger{margin:0!important;padding:0!important;background:#fff!important}.local-ledger-print-root{width:100%;color:#111;font-family:Arial,sans-serif}.local-ledger-print-root *{box-sizing:border-box}.local-ledger-print-root h1{text-align:center;margin:0 0 2mm;font-size:18px}.local-ledger-print-root .print-info{text-align:center;line-height:1.45;margin-bottom:4mm;font-size:11px}.local-ledger-print-root table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:${isLedgerLeaf?'10px':'9px'}}.local-ledger-print-root th,.local-ledger-print-root td{border:1px solid #333;padding:1.8mm 1.2mm;overflow-wrap:anywhere}.local-ledger-print-root th{background:#eee!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}.local-ledger-print-root thead{display:table-header-group}.local-ledger-print-root tr{break-inside:avoid;page-break-inside:avoid}.local-ledger-print-root th:first-child,.local-ledger-print-root td:first-child{width:24mm;white-space:nowrap}.local-ledger-print-root th:nth-last-child(4),.local-ledger-print-root td:nth-last-child(4),.local-ledger-print-root th:nth-last-child(3),.local-ledger-print-root td:nth-last-child(3),.local-ledger-print-root th:nth-last-child(2),.local-ledger-print-root td:nth-last-child(2){width:${isLedgerLeaf?'25mm':'27mm'};text-align:right;white-space:nowrap}.local-ledger-print-root .print-totals{display:flex;justify-content:flex-end;gap:7mm;margin-top:4mm;font-size:11px;font-weight:bold;break-inside:avoid}}`;
  printStyle.textContent+=' .local-ledger-print-root .ledger-report-heading{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8mm;margin-bottom:3mm;break-inside:avoid}.local-ledger-print-root .ledger-report-heading h1{text-align:left;font-size:12px;font-weight:400;margin:0 0 1mm;overflow-wrap:anywhere}.local-ledger-print-root .ledger-report-heading .print-info{text-align:left;font-size:11px;line-height:1.3;margin:0;overflow-wrap:anywhere}';
  document.head.appendChild(printStyle);document.body.appendChild(printRoot);
  let cleaned=false;const cleanup=()=>{if(cleaned)return;cleaned=true;document.body.classList.remove('printing-local-ledger');printRoot.remove();printStyle.remove();};
  printRoot.querySelector('[data-action="close"]')?.addEventListener('click',cleanup);
  printRoot.querySelector('[data-action="print"]')?.addEventListener('click',async(event)=>{
   const printButton=event.currentTarget;
   if(printButton.disabled)return;
   printButton.disabled=true;printButton.textContent='Printing...';
   const html=`<!doctype html><html><head><meta charset="utf-8"><title>${safe(title)}</title><style>${printStyle.textContent}</style></head><body class="printing-local-ledger">${printRoot.outerHTML}</body></html>`;
   try{
    const desktopPrint=window.badizoDesktop?.printHtml;
    if(desktopPrint){await desktopPrint({html,mode:'A4',silent:false});cleanup();return;}
    const ledgerPrintWindow=window.open('','_blank','popup=yes,width=1100,height=800');
    if(!ledgerPrintWindow){printButton.disabled=false;printButton.textContent='Print';setError('Print window was blocked. Allow pop-ups and try again.');return;}
    ledgerPrintWindow.document.open();ledgerPrintWindow.document.write(html);ledgerPrintWindow.document.close();
    const finishPrint=()=>{try{if(!ledgerPrintWindow.closed)ledgerPrintWindow.close();}catch(_err){}cleanup();};
    ledgerPrintWindow.addEventListener('afterprint',finishPrint,{once:true});
    window.setTimeout(()=>{ledgerPrintWindow.focus();ledgerPrintWindow.print();},300);
   }catch(_err){printButton.disabled=false;printButton.textContent='Print';setError('Unable to print ledger.');}
  });  window.setTimeout(cleanup,600000);
 }
 const ledgerTableBody=useMemo(()=>(<tbody>{visibleRows.length?visibleRows.map(r=><tr key={r.id}><td className="ledger-date-cell">{formatLedgerDate(r.entry_date)}{!r.is_opening&&Number(r.has_diary_reminder)===1&&<><span className="local-diary-reminder-dot" role="img" aria-label="Added to Payment Diary" title="Added to Payment Diary"/>{Number(r.has_diary_payment)===1&&<span className="local-diary-paid-dot" role="img" aria-label="Payment Diary bill fully paid" title="Payment Diary bill fully paid"/>}</>}</td>{!selected&&<td className="ledger-name-column">{r.account_name}</td>}<td className="ledger-details-cell">{uppercaseDetails(r.details)||'-'}</td><td className="ledger-remarks-cell">{capitalizeFirstLetter(r.remarks)||'-'}</td><td className="ledger-clear-column">{r.is_opening?'-':<button type="button" className={`local-clear-check ${Number(r.is_cleared) ? 'checked' : ''}`.trim()} aria-label={Number(r.is_cleared)?'Mark entry not cleared':'Mark entry cleared'} aria-pressed={Boolean(Number(r.is_cleared))} onClick={()=>toggleCleared(r)}>{Number(r.is_cleared) ? '✓' : ''}</button>}</td><td>{Number(r.dr_amount)?formatLedgerAmount(r.dr_amount):'-'}</td><td>{Number(r.cr_amount)?formatLedgerAmount(r.cr_amount):'-'}</td><td><span className={Number(r.balance)<0?'ledger-balance-cr':''}>{formatLedgerAmount(Math.abs(Number(r.balance)))}</span></td><td><strong className={`ledger-entry-type ${ledgerEntryType(r).toLowerCase()}`}>{ledgerEntryType(r)}</strong></td><td>{r.is_opening?'-':<button onClick={()=>edit(r)}>Edit</button>}</td></tr>):<tr><td colSpan="10">No entries for selected dates.</td></tr>}</tbody>),[visibleRows,selected,toggleCleared,edit]);
 return <div className={`local-accounts-view ${scope==='LOCAL'?'local-scope-local':'local-scope-non-local'}`}>
 <dialog ref={duplicateDialogRef} aria-labelledby="local-duplicate-title"
  aria-describedby="local-duplicate-message" onClose={handleDuplicateClose}
  style={{maxWidth:'min(360px, calc(100% - 32px))',border:'1px solid #c78a39',borderRadius:8,padding:20}}>
  <h2 id="local-duplicate-title">Double Posting</h2>
  <p id="local-duplicate-message">An entry with the same date, details and amount was already posted to this ledger.</p>
  <form method="dialog" style={{display:'flex',alignItems:'center',gap:8}}>
   <button type="submit" value="cancel" className="primary-button" autoFocus>Cancel</button>
   <button type="submit" value="continue" className="secondary-button">Continue</button>
  </form>
 </dialog>
 <dialog ref={deleteDialogRef} aria-labelledby="local-ledger-delete-title"
  onCancel={event => { if (deletingLedgerRef.current) event.preventDefault(); }}>
  <h2 id="local-ledger-delete-title">Delete {deleteTarget?.scope === 'LOCAL' ? 'Local' : 'Non-Local'} Ledger</h2>
  <p>This permanently deletes <strong>{deleteTarget?.name}</strong>, all its entries, and linked Payment Diary records.</p>
  <form className="form-stack" onSubmit={confirmLedgerDelete}>
   <label>Type the ledger name to confirm
    <input value={deleteName} onChange={event => { setDeleteName(event.target.value); setDeleteError(''); }}
     autoFocus autoComplete="off" required disabled={isDeletingLedger} />
   </label>
   {deleteError && <p className="form-error" role="alert">{deleteError}</p>}
   <div className="actions-row">
    <button type="button" disabled={isDeletingLedger} onClick={() => deleteDialogRef.current.close()}>Cancel</button>
    <button type="submit" className="local-ledger-delete-button" disabled={isDeletingLedger}>
     {isDeletingLedger ? 'Deleting…' : 'Delete Ledger'}
    </button>
   </div>
  </form>
 </dialog>
 <section className="panel local-entry-panel"><div className="local-entry-heading-row"><div className="panel-header"><div><h2>{scope==='LOCAL'?'Local Account Book':'Non-Local Account Book'}</h2><p>Independent manual DR / CR accounts</p></div></div><strong className="local-current-scope" aria-live="polite">Current View: {scope==='LOCAL'?'LOCAL':'NON-LOCAL'}</strong><div className="local-scope-tabs"><button className={scope==='LOCAL'?'active':''} onClick={()=>changeScope('LOCAL')}>Local</button><button className={scope==='NON_LOCAL'?'active':''} onClick={()=>changeScope('NON_LOCAL')}>Non-Local</button></div></div>
 <form className="local-entry-grid" onSubmit={submit}><label>Date<input type="date" min="2000-01-01" max="2099-12-31" value={form.entry_date} onChange={e=>handleEntryDate(e.target.value)} required/></label><label className="local-account-name-field">Name<div className="local-account-name-wrap"><input id="local-account-name-input" value={form.account_name} onChange={e=>handleNameChange(e.target.value)} onFocus={()=>form.account_name.trim().length>=1&&setSuggestionsOpen(true)} onBlur={()=>window.setTimeout(()=>setSuggestionsOpen(false),150)} onKeyDown={handleNameKeyDown} autoComplete="off" required/>{suggestionsOpen&&accountSuggestions.length>0&&<div className="local-account-suggestions" role="listbox">{accountSuggestions.map((ledger,index)=><button type="button" key={ledger.name} className={index===suggestionIndex?'active':''} onMouseDown={e=>e.preventDefault()} onClick={()=>chooseAccount(ledger)}><strong>{ledger.name}</strong><small>{[ledger.phone_number,ledger.gst_number,ledger.address_details].filter(Boolean).join(' | ')||`${ledger.entries} entries`}</small></button>)}</div>}</div></label><label>Details<input id="local-entry-details" value={form.details} onChange={e=>update('details',uppercaseDetails(e.target.value))}/></label><label>Remarks<input value={form.remarks} onChange={e=>update('remarks',capitalizeFirstLetter(e.target.value))}/></label><label>Days (optional)<input aria-label="Days (optional)" type="number" min="0" max="3650" step="1" placeholder="Bill reminder" value={form.credit_days??''} onChange={e=>update('credit_days',e.target.value)}/></label><label>DR<input data-submit-on-enter="true" type="number" min="0" step="0.01" value={form.dr_amount} onChange={e=>update('dr_amount',e.target.value)}/></label><label>CR<input data-submit-on-enter="true" type="number" min="0" step="0.01" value={form.cr_amount} onChange={e=>update('cr_amount',e.target.value)}/></label><button className="primary-button" disabled={isSavingEntry}>{isSavingEntry?'Saving...':editId?'Update Entry':selected?`Post to ${selected}`:'Add Entry'}</button>{editId&&<button type="button" onClick={()=>{setEditId(null);setForm({...blank(),account_name:selected});}}>Cancel</button>}</form>{error&&<p className="form-error">{error}</p>}{message&&<p className="form-success">{message}</p>}</section>
 <section className="local-book-layout"><aside className="panel local-ledger-list"><h3>{scope==='LOCAL'?'Local':'Non-Local'} Ledgers</h3><div id="local-ledger-name-scroll" className="local-ledger-name-scroll"><button className={!selected?'active':''} onClick={()=>setSelected('')}>Day Book (All)</button>{data.ledgers.map(l=><button key={l.name} className={selected===l.name?'active':''} onClick={()=>chooseAccount(l)}><span>{l.name}</span><small>{l.entries}</small></button>)}</div></aside><div className="panel local-book"><div className={`local-book-toolbar${nameEdit?' name-editing':''}`}> <div className="local-ledger-title"><div className="local-ledger-title-row"><h2>{selected||`${scope==='LOCAL'?'Local':'Non-Local'} Day Book`}</h2></div><span>{selected?'Ledger Book':'Day Book'} · Financial Year {new Date(from).getFullYear()}-{String(new Date(from).getFullYear()+1).slice(-2)}</span></div><div className="local-date-filter">{selected&&(nameEdit?<div className="local-ledger-name-edit"><input autoFocus maxLength="180" value={ledgerName} onChange={e=>setLedgerName(e.target.value.toUpperCase())} onKeyDown={e=>{if(e.key==='Enter')saveLedgerName();if(e.key==='Escape'){setNameEdit(false);setLedgerName(selected);}}}/><button onClick={saveLedgerName}>Save</button><button onClick={()=>{setNameEdit(false);setLedgerName(selected);}}>Cancel</button></div>:<button className="local-ledger-name-button" onClick={()=>{setLedgerName(selected);setNameEdit(true);}}>Edit Name</button>)}{selected&&<button className="local-ledger-delete-button" onClick={removeLedger}>Delete Ledger</button>}<input type="date" value={from} onChange={e=>setFrom(e.target.value)}/><input type="date" value={to} onChange={e=>setTo(e.target.value)}/><button onClick={load}>View</button>{selected&&<button onClick={startAdd}>+ Add</button>}<button onClick={excel}>Excel</button><button onClick={downloadLedgerPdf}>A4 PDF</button><button onClick={printLedger}>Print</button></div></div>
 {selected&&<div className="ledger-profile">{profileEdit?<><textarea placeholder="Address / other details" value={profile.address_details} onChange={e=>setProfile(p=>({...p,address_details:e.target.value}))}/><input placeholder="Phone number" value={profile.phone_number} onChange={e=>setProfile(p=>({...p,phone_number:e.target.value}))}/><input placeholder="GST number" value={profile.gst_number} onChange={e=>setProfile(p=>({...p,gst_number:e.target.value}))}/><button onClick={saveProfile}>Save Heading</button><button onClick={()=>setProfileEdit(false)}>Cancel</button></>:<><div><strong>Address / Details:</strong> {profile.address_details||'-'}</div><div><strong>Phone:</strong> {profile.phone_number||'-'} &nbsp; <strong>GST:</strong> {profile.gst_number||'-'}</div><button onClick={()=>setProfileEdit(true)}>Edit Heading</button></>}</div>}
 <div className="local-summary-row"><div className="local-totals"><div>DR Total <strong>{formatLedgerAmount(totals.dr)}</strong></div><div>CR Total <strong>{formatLedgerAmount(totals.cr)}</strong></div><div>Balance <strong className={balance<0?'negative':'positive'}>{balance>=0?'+':'-'} {formatLedgerAmount(Math.abs(balance))} {balance>=0?'DR':'CR'}</strong></div></div><div className="local-ledger-pagination" style={{display:'flex',justifyContent:'flex-end',alignItems:'center',gap:10,padding:'8px 0'}}><span aria-live="polite">{rows.length?currentPage*LEDGER_PAGE_SIZE+1:0}–{Math.min((currentPage+1)*LEDGER_PAGE_SIZE,rows.length)} of {rows.length} entries</span><button type="button" disabled={currentPage===0} onClick={()=>setLedgerPage(currentPage-1)}>Previous</button><button type="button" disabled={currentPage===pageCount-1} onClick={()=>setLedgerPage(currentPage+1)}>Next</button></div></div><div className="local-table-with-controls"><div id="local-ledger-table-scroll" className="local-table-scroll"><table className={`history-table local-account-table ${selected?'ledger-leaf-table':'day-book-table'}`}><thead><tr><th className="ledger-date-cell">Date</th>{!selected&&<th className="ledger-name-column">Name</th>}<th className="ledger-details-cell">Details</th><th className="ledger-remarks-cell">Remarks</th><th className="ledger-clear-column">Clear</th><th>DR</th><th>CR</th><th>Balance</th><th>DR/CR</th><th>Edit</th></tr></thead>{ledgerTableBody}</table></div></div></div></section></div>;
}
