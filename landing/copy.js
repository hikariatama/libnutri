const copy = document.querySelector('#copy');
const endpoint = document.querySelector('#endpoint');
if (navigator.clipboard && copy && endpoint) {
  copy.hidden = false;
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(endpoint.textContent);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Select the address to copy';
    }
  });
}
