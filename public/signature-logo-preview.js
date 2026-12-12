const fallback = document.getElementById("fallback");

// The composer passes the URL in the fragment, so it never reaches the app server.
try {
  const url = new URL(decodeURIComponent(location.hash.slice(1)));
  if (url.protocol === "https:" && !url.username && !url.password) {
    const img = new Image();
    img.alt = "Signature logo";
    img.referrerPolicy = "no-referrer";
    img.onload = () => document.body.replaceChildren(img);
    img.onerror = () => (fallback.hidden = false);
    img.src = url.href;
  } else fallback.hidden = false;
} catch {
  fallback.hidden = false;
}
