// Owner-facing demo of missed-call text replies. A simulation: nothing is sent.
const $=id=>document.getElementById(id);
const num=(id,max=Infinity)=>Math.min(max,Math.max(0,Number($(id).value)||0));
function calc(){const jobs=num('calls')*52/12*num('real',10)/10*num('saved',10)/10;$('jobs').textContent=jobs.toFixed(1);$('money').textContent='$'+Math.round(jobs*num('ticket')).toLocaleString('en-US')}
const company=()=>$('name').value.trim()||'Your HVAC Company';
function add(t,c){const d=document.createElement('div');d.className='m '+c;d.textContent=t;$('chat').append(d);$('chat').scrollTop=$('chat').scrollHeight}
const script=()=>[
['Missed call, 6:42 PM','note'],
[`Hi, this is ${company()}. Sorry we missed you. What's going on with your system? If you smell gas, leave the house and call 911. Reply STOP to opt out.`,'biz'],
['Furnace is running but blowing cold air','cust'],
["Got it. What's the address, and is anyone there elderly or very young?",'biz'],
['418 Maple St. We have a baby','cust'],
["Thanks. I've saved your details and marked this urgent. Someone still needs to call you to confirm a time. Is this the best number?",'biz'],
['Yes','cust'],
['The owner sees the address, the problem and the urgent flag, ready to call back','note']];
function reset(){$('chat').replaceChildren();add('Press “Miss a call” to start','note')}
$('play').onclick=async()=>{$('play').disabled=true;$('name').disabled=true;$('chat').replaceChildren();for(const [t,c] of script()){add(t,c);await new Promise(r=>setTimeout(r,1500))}$('play').disabled=false;$('name').disabled=false;$('play').textContent='Play it again'};
$('name').oninput=()=>{$('biz').textContent=company();reset()};
['calls','ticket','real','saved'].forEach(i=>$(i).oninput=calc);const prefill=new URLSearchParams(location.search).get('company');if(prefill)$('name').value=prefill.slice(0,50);
$('biz').textContent=company();calc();reset();
