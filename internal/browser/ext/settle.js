export default function settle() {
  return new Promise((resolve) => {
    let changed = false;
    const finish = () => {
      observer.disconnect();
      clearTimeout(quiet);
      clearTimeout(cap);
      resolve(changed);
    };
    const observer = new MutationObserver(() => {
      changed = true;
      clearTimeout(quiet);
      quiet = setTimeout(finish, 150);
    });
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    let quiet = setTimeout(finish, 450);
    const cap = setTimeout(finish, 1150);
  });
}
