/** Wait for a frame between layout and reveal; some hidden webviews suspend animation frames. */
export function afterWindowLayout(): Promise<void> {
  return new Promise((resolve) => {
    let frame: number;
    const finish = () => {
      clearTimeout(deadline);
      cancelAnimationFrame(frame);
      document.documentElement.getBoundingClientRect();
      resolve();
    };
    const deadline = setTimeout(finish, 100);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(finish);
    });
  });
}
