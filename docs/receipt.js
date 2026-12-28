// All values (including untrusted symbols, addresses and error strings) are plain text.
(function(){
  const logo='<svg aria-hidden="true" class="dt-mark" fill="none" viewBox="2 0 34 38" xmlns="http://www.w3.org/2000/svg"><path d="M26 0h9v36h-8v-2.7a15 15 0 1 1-1-23.2V0Zm.2 22a7.9 7.9 0 1 0-15.8 0 7.9 7.9 0 0 0 15.8 0Z" fill="currentColor" fill-rule="evenodd"></path><path d="m18.3 22 9.5-10.6" stroke="currentColor" stroke-width="2.7"></path><circle cx="18.3" cy="22" fill="currentColor" r="3.45"></circle></svg>';
  function text(parent,tag,value,style){
    const el=document.createElement(tag);
    if(style)el.className=style;
    el.textContent=value==null||value===''?'—':String(value);
    parent.append(el);
    return el;
  }
  window.dtSlip=function(title,network,figures,rows,label,href,note){
    const paper=document.getElementById('toolSlip');
    if(!paper)return;
    const draw=document.createElement('div');
    draw.innerHTML='<div class="slipTitle">'+logo+'</div><div class="figures"></div><div class="slipRows"></div><div class="tear"><span class="stripe" aria-hidden="true"></span></div>';
    const [head,nums,list,foot]=draw.children;
    text(head,'b',title);text(head,'small',network);
    if(figures.length===1)nums.classList.add('solo');
    for(const [k,v] of figures){
      const col=document.createElement('div');nums.append(col);
      text(col,'small',k);
      const size=String(v??'').length;
      text(col,'strong',v,size>10?'tiny':size>6?'small':'');
    }
    for(const [k,v] of rows){
      const row=document.createElement('div');list.append(row);row.className='slipRow';
      text(row,'span',k);text(row,'b',v);
    }
    const action=text(foot,href?'a':'span',label);
    if(href)action.href=href;
    foot.prepend(action);
    if(note)text(draw,'div',note,'dt-stamp');
    if(draw.innerHTML!==paper.innerHTML)paper.replaceChildren(...draw.childNodes);
  };
})();
