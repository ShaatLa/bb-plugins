// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,waitFor} from '@testing-library/react';
import {renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {ConversationOutline} from './conversation-outline';
afterEach(() => { cleanup(); localStorage.clear(); });
const rpc={ownMessages:()=>({messages:[] as {seq:number;answer:boolean}[]})};
it('loads the owner outline only when opened and jumps to its message sequence', async () => {
  const conversationOutline=vi.fn(async()=>({items:[{id:'thr_example:user-seed:5',role:'user',preview:'First question'},{id:'thr_example:user-seed:9',role:'user',preview:'Next question'}],maxSeq:9})), onJump=vi.fn();
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump},{rpc,sdk:{threads:{conversationOutline}}} as any);
  expect(conversationOutline).not.toHaveBeenCalled();
  fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  fireEvent.click(await slot.findByRole('button',{name:'First question'}));
  expect(onJump).toHaveBeenCalledWith(5);
  expect(slot.queryByRole('dialog')).toBeNull();
});
it('shows each entry as one plain line and names another agent as the sender', async () => {
  const conversationOutline=vi.fn(async()=>({items:[{id:'thr_example:user-seed:2',role:'user',preview:'# **Plan** for the week\nmore'},{id:'thr_example:user-seed:3',role:'user',preview:'> quoted\n\nmy reply'},{id:'thr_example:user-seed:4',role:'user',preview:'[bb message from thread:thr_sender] Review done'},{id:'thr_example:user-seed:6',role:'user',preview:'[bb system]\n\n@thread:thr_sender completed:'}],maxSeq:4}));
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump:()=>{}},{rpc,sdk:{threads:{conversationOutline}},sidebarThreads:{threads:[{id:'thr_sender',title:'Manager'}],projects:[]}} as any);
  fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  for (const name of ['Plan for the week','my reply','Manager: Review done','bb: Manager completed:']) expect(await slot.findByRole('button',{name})).toBeTruthy();
});
it('names the outline button in a hover tooltip', () => {
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump:()=>{}},{rpc,sdk:{threads:{conversationOutline:vi.fn()}}} as any);
  expect(slot.getByRole('button',{name:'Thread table of contents'}).getAttribute('title')).toBe('Table of contents');
});
it('lists the newest message first, one line per entry that opens in full on hover or focus, and closes on Escape', async () => {
  const long='A long question that runs well past one line of the list, so it is cut';
  const conversationOutline=vi.fn(async()=>({items:[{id:'thr_example:user-seed:2',role:'user',preview:'Old one'},{id:'thr_example:user-seed:5',role:'user',preview:long}],maxSeq:5})), onJump=vi.fn();
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump},{rpc,sdk:{threads:{conversationOutline}}} as any);
  fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  await slot.findByRole('button',{name:long});
  const list=slot.getByRole('dialog'), entries=list.querySelectorAll('button[title]');
  expect(Array.from(entries).map(b=>b.textContent)).toEqual([long,'Old one']);
  expect(entries[0]!.className).toContain('truncate'); expect(entries[0]!.getAttribute('title')).toBe(long);
  // jsdom does not apply :hover styles, so the classes are the contract.
  expect(entries[0]!.className.split(' ')).toEqual(expect.arrayContaining(['hover:whitespace-normal','focus-visible:whitespace-normal']));
  fireEvent.keyDown(list,{key:'Escape'});
  expect(slot.queryByRole('dialog')).toBeNull();
  fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  fireEvent.click(await slot.findByRole('button',{name:long}));
  expect(onJump).toHaveBeenCalledWith(5);
});
it('closes on Escape with focus still on the button, and keeps the list inside the viewport as it resizes', async () => {
  const conversationOutline=vi.fn(async()=>({items:[],maxSeq:0}));
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump:()=>{}},{rpc,sdk:{threads:{conversationOutline}}} as any);
  const button=slot.getByRole('button',{name:'Thread table of contents'}), box=button.parentElement as HTMLElement;
  let right=1000; box.getBoundingClientRect=()=>({right,left:right-30,top:0,bottom:30,width:30,height:30,x:right-30,y:0,toJSON:()=>({})});
  const size=(w:number)=>{Object.defineProperty(window,'innerWidth',{configurable:true,value:w}); fireEvent(window,new Event('resize'));};
  size(1200); fireEvent.click(button);
  const list=slot.getByRole('dialog');
  // Wide window: 288 px wide, right-aligned to the button.
  expect([list.style.width,list.style.left]).toEqual(['288px','712px']);
  // A button near the left edge: the list shifts right to stay on screen.
  right=120; size(1200); expect(list.style.left).toBe('8px');
  // A short landscape window: the list ends above the bottom edge, so its last entries scroll into view.
  const tall=(h:number)=>Object.defineProperty(window,'innerHeight',{configurable:true,value:h});
  tall(1000); size(1200); expect([list.style.top,list.style.maxHeight]).toEqual(['34px','288px']);
  tall(150); size(1200); expect([list.style.top,list.style.maxHeight]).toEqual(['34px','108px']);
  // A button low in a short window: the list opens above it, within the space there.
  let bottom=230; box.getBoundingClientRect=()=>({right,left:right-30,top:bottom-30,bottom,width:30,height:30,x:right-30,y:bottom-30,toJSON:()=>({})});
  tall(300); size(1200); expect([list.style.top,list.style.bottom,list.style.maxHeight]).toEqual(['','104px','188px']);
  tall(1000); bottom=30;
  // A phone-width window after rotation: the list narrows to the viewport.
  right=360; size(375); expect([list.style.width,list.style.left]).toEqual(['288px','72px']);
  button.focus(); fireEvent.keyDown(button,{key:'Escape'});
  expect(slot.queryByRole('dialog')).toBeNull();
});
it('filters to the owner’s messages, with or without their answers, and remembers the choice for every chat', async () => {
  const conversationOutline=vi.fn(async()=>({items:[[2,'Own request'],[4,'[bb message from thread:thr_sender] Review done'],[6,'> Ship it? yes'],[8,'/compact']].map(([seq,preview])=>({id:`thr_example:user-seed:${seq}`,role:'user',preview})),maxSeq:8}));
  let resolve!:(value:{messages:{seq:number;answer:boolean}[]})=>void;
  const pending=new Promise<{messages:{seq:number;answer:boolean}[]}>(done=>{resolve=done;}), own=vi.fn(()=>pending), options={rpc:{ownMessages:own},sdk:{threads:{conversationOutline}}} as any;
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump:()=>{}},options);
  const toggle=()=>fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  const rows=()=>Array.from(slot.getByRole('dialog').querySelectorAll('button[title]')).map(b=>b.textContent);
  const press=(name:string)=>fireEvent.click(slot.getByRole('button',{name}));
  const pressed=()=>Array.from(slot.getByRole('group',{name:'Filter messages'}).querySelectorAll('[aria-pressed=true]')).map(b=>b.textContent);
  toggle(); await slot.findByRole('button',{name:'Own request'});
  expect(own).not.toHaveBeenCalled();
  expect(pressed()).toEqual(['All']); expect(rows()).toHaveLength(4);
  const loading=()=>slot.queryByRole('status')?.textContent;
  expect(loading()).toBeUndefined();
  // Until the owner's messages arrive, either Mine filter says so and claims no empty result.
  for (const name of ['Mine, excl. answers','Mine']) { press(name); expect([loading(),rows(),slot.queryByText('No messages match this filter.')]).toEqual(['Loading messages…',[],null]); }
  expect(own).toHaveBeenCalledWith({threadId:'thr_example'});
  await act(async()=>{ resolve({messages:[{seq:2,answer:false},{seq:6,answer:true}]}); });
  expect(loading()).toBeUndefined(); expect(rows()).toEqual(['Ship it? yes','Own request']);
  press('Mine, excl. answers'); expect(rows()).toEqual(['Own request']);
  press('All'); expect(rows()).toHaveLength(4);
  press('Mine'); expect(rows()).toEqual(['Ship it? yes','Own request']);
  expect([conversationOutline.mock.calls.length,own.mock.calls.length]).toEqual([1,1]);
  press('Mine, excl. answers');
  cleanup();
  const other=renderSlot({component:ConversationOutline},{threadId:'thr_other',onJump:()=>{}},{rpc:{ownMessages:()=>({messages:[]})},sdk:{threads:{conversationOutline}}} as any);
  fireEvent.click(other.getByRole('button',{name:'Thread table of contents'}));
  expect(await other.findByText('No messages match this filter.')).toBeTruthy();
  expect(other.getByRole('button',{name:'Mine, excl. answers'}).getAttribute('aria-pressed')).toBe('true');
});
it('shows All when the owner’s messages cannot be read, and the error only under a Mine filter', async () => {
  const conversationOutline=vi.fn(async()=>({items:[{id:'thr_example:user-seed:2',role:'user',preview:'Own request'}],maxSeq:2}));
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump:()=>{}},{rpc:{ownMessages:()=>{ throw new Error('store unavailable'); }},sdk:{threads:{conversationOutline}}} as any);
  fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  expect(await slot.findByRole('button',{name:'Own request'})).toBeTruthy();
  expect(slot.queryByRole('alert')).toBeNull();
  fireEvent.click(slot.getByRole('button',{name:'Mine'}));
  expect((await slot.findByRole('alert')).textContent).toContain('store unavailable');
  expect(slot.queryByRole('status')).toBeNull();
  expect(slot.queryByRole('button',{name:'Own request'})).toBeNull();
  expect(slot.queryByText('No messages match this filter.')).toBeNull();
});
it('asks for the owner’s messages only under a Mine filter, once per open', async () => {
  const conversationOutline=vi.fn(async()=>({items:[{id:'thr_example:user-seed:2',role:'user',preview:'Own request'}],maxSeq:2})), own=vi.fn(()=>({messages:[{seq:2,answer:false}]}));
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_example',onJump:()=>{}},{rpc:{ownMessages:own},sdk:{threads:{conversationOutline}}} as any);
  const toggle=()=>fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  for (let i=0;i<5;i++) { toggle(); await slot.findByRole('button',{name:'Own request'}); toggle(); }
  expect([conversationOutline.mock.calls.length,own.mock.calls.length]).toEqual([5,0]);
  // A saved Mine filter asks for both at once, again on each open.
  localStorage.setItem('answers:outline-filter','mine');
  for (let i=1;i<=2;i++) { toggle(); await slot.findByRole('button',{name:'Own request'}); expect(own).toHaveBeenCalledTimes(i); toggle(); }
});
it('drops a late answer for the chat shown before', async () => {
  localStorage.setItem('answers:outline-filter','mine');
  const conversationOutline=vi.fn(async({threadId}:{threadId:string})=>({items:[{id:`${threadId}:user-seed:2`,role:'user',preview:`Request in ${threadId}`}],maxSeq:2}));
  const late:((value:{messages:{seq:number;answer:boolean}[]})=>void)[]=[], own=vi.fn(()=>new Promise(resolve=>late.push(resolve)));
  const slot=renderSlot({component:ConversationOutline},{threadId:'thr_one',onJump:()=>{}},{rpc:{ownMessages:own},sdk:{threads:{conversationOutline}}} as any);
  fireEvent.click(slot.getByRole('button',{name:'Thread table of contents'}));
  slot.rerender(<ConversationOutline threadId="thr_two" onJump={()=>{}} />);
  await waitFor(()=>expect(own).toHaveBeenCalledTimes(2));
  await act(async()=>{ late[1]!({messages:[{seq:2,answer:false}]}); });
  await slot.findByRole('button',{name:'Request in thr_two'});
  await act(async()=>{ late[0]!({messages:[]}); });
  expect(slot.getByRole('button',{name:'Request in thr_two'})).toBeTruthy();
});
