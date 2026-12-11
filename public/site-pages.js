document.addEventListener('DOMContentLoaded',()=>{const menu=document.querySelector('.site-menu'),nav=document.querySelector('.site-nav');if(menu&&nav){menu.addEventListener('click',()=>{const open=nav.classList.toggle('open');menu.setAttribute('aria-expanded',String(open));});nav.querySelectorAll('a').forEach(a=>a.addEventListener('click',()=>{nav.classList.remove('open');menu.setAttribute('aria-expanded','false');}));document.addEventListener('click',e=>{if(!nav.contains(e.target)&&!menu.contains(e.target)){nav.classList.remove('open');menu.setAttribute('aria-expanded','false');}});}document.querySelectorAll('[data-year]').forEach(el=>el.textContent=String(new Date().getFullYear()));  const counters=Array.from(document.querySelectorAll('[data-count]'));
  if(counters.length){
    const format=value=>{
      const number=Math.floor(value);
      const mode=counters.find(el=>el.dataset.format)?.dataset.format;
      if(mode==='million'&&number>=1000000)return (number/1000000).toFixed(number%1000000===0?0:1).replace(/\\.0$/,'')+'M+';
      if(mode==='thousand'&&number>=1000)return Math.floor(number/1000)+'K+';
      return number.toLocaleString()+'+';
    };
    const animate=el=>{
      const target=Number(el.dataset.count)||0;
      const duration=1500;
      const start=performance.now();
      const step=now=>{
        const progress=Math.min((now-start)/duration,1);
        const eased=1-Math.pow(1-progress,3);
        const value=target*eased;
        el.textContent=progress===1?(el.dataset.format==='million'?'1M+':el.dataset.format==='thousand'?'500K+':target.toLocaleString()+'+'):format(value);
        if(progress<1)requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
    if('IntersectionObserver' in window){
      const observer=new IntersectionObserver(entries=>entries.forEach(entry=>{
        if(entry.isIntersecting){animate(entry.target);observer.unobserve(entry.target);}
      }),{threshold:.45});
      counters.forEach(el=>observer.observe(el));
    }else counters.forEach(animate);
  }
});