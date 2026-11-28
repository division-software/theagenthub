// The page list slides in on narrow screens.
const btn = document.querySelector(".menu");
const side = document.getElementById("side");
btn?.addEventListener("click", () => {
  const open = document.body.classList.toggle("side-open");
  btn.setAttribute("aria-expanded", String(open));
});
side?.addEventListener("click", (e) => {
  if (e.target.closest("a")) document.body.classList.remove("side-open");
});
// Keep the current page in view in a long page list, without scrolling the page itself.
const current = side?.querySelector("[aria-current]");
if (current && side.scrollHeight > side.clientHeight) side.scrollTop = current.offsetTop - side.clientHeight / 2;
