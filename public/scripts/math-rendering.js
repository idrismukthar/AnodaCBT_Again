(() => {
  let pendingTypesetting = Promise.resolve();

  window.typesetMathSafely = (root) => {
    const mathJax = window.MathJax;
    if (!mathJax || !mathJax.startup || !mathJax.typesetPromise) {
      return Promise.reject(new Error("MathJax is unavailable."));
    }

    const roots = root ? [root] : undefined;
    pendingTypesetting = pendingTypesetting
      .catch((error) => {
        console.error("Previous MathJax typesetting failed:", error);
      })
      .then(() => mathJax.startup.promise)
      .then(() => {
        if (roots) mathJax.typesetClear(roots);
        return mathJax.typesetPromise(roots);
      });

    return pendingTypesetting;
  };
})();
