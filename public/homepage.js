document.addEventListener('DOMContentLoaded',()=>{
  document.querySelectorAll('[data-login]').forEach(button=>button.addEventListener('click',()=>{window.location.href='/login';}));
  const year=document.getElementById('home-year');if(year)year.textContent=new Date().getFullYear();
  const menu=document.getElementById('site-menu');const nav=document.querySelector('.z2-nav');
  if(menu&&nav){menu.addEventListener('click',()=>{const open=nav.classList.toggle('open');menu.setAttribute('aria-expanded',String(open));});nav.querySelectorAll('a').forEach(link=>link.addEventListener('click',()=>nav.classList.remove('open')));document.addEventListener('click',event=>{if(!nav.contains(event.target)&&!menu.contains(event.target))nav.classList.remove('open');});}
  const slides=Array.from(document.querySelectorAll('.z2-photo-slide'));
  const dots=Array.from(document.querySelectorAll('[data-slide]'));
  const count=document.querySelector('.z2-slider-count');const next=document.querySelector('.z2-slider-next');
  if(slides.length&&dots.length){
    let active=0;let timer=null;
    const show=index=>{active=(index+slides.length)%slides.length;slides.forEach((slide,i)=>{const selected=i===active;slide.classList.toggle('is-active',selected);slide.setAttribute('aria-hidden',String(!selected));});dots.forEach((dot,i)=>{const selected=i===active;dot.classList.toggle('is-active',selected);dot.setAttribute('aria-pressed',String(selected));});if(count)count.textContent=String(active+1).padStart(2,'0')+' / '+String(slides.length).padStart(2,'0');};
    const stop=()=>{if(timer){window.clearInterval(timer);timer=null;}};
    const start=()=>{stop();if(!window.matchMedia('(prefers-reduced-motion: reduce)').matches)timer=window.setInterval(()=>show(active+1),6000);};
    dots.forEach(dot=>dot.addEventListener('click',()=>{show(Number(dot.dataset.slide)||0);start();}));
    if(next)next.addEventListener('click',()=>{show(active+1);start();});
    const slider=document.querySelector('.z2-photo-slider');if(slider){slider.addEventListener('mouseenter',stop);slider.addEventListener('mouseleave',start);slider.addEventListener('focusin',stop);slider.addEventListener('focusout',start);document.addEventListener('visibilitychange',()=>document.hidden?stop():start());}
    show(0);start();
  }
});