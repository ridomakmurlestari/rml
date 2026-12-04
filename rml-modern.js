/* RML Modern UI — hanya menandai menu navigasi aktif. Tidak menyentuh data/logika. */
(function(){
  var MAP={dashboardView:0,dailyAreaView:1,customerView:1,detailView:1,formView:1,visitView:1,
    outsideAreaOrderView:1,finishAreaView:1,historyView:2,accountView:4};
  function update(){
    var nav=document.querySelector('.bottom-nav'); if(!nav) return;
    var btns=nav.querySelectorAll('button'); if(!btns.length) return;
    var views=document.querySelectorAll('main .view'), idx=-1;
    for(var i=0;i<views.length;i++){
      if(!views[i].classList.contains('hidden')){
        idx=(views[i].id in MAP)?MAP[views[i].id]:3; break;
      }
    }
    btns.forEach(function(b,i){
      var on=i===idx;
      b.classList.toggle('active',on);
      if(on) b.setAttribute('aria-current','page'); else b.removeAttribute('aria-current');
    });
  }
  function start(){
    var main=document.querySelector('main'); if(!main) return;
    new MutationObserver(update).observe(main,{attributes:true,subtree:true,attributeFilter:['class']});
    update();
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',start); else start();
})();
