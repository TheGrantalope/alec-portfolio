Promise.all([
    fetch('data/resume-ad.json').then(r => r.ok ? r.json() : null),
    fetch('data/resume-general.json').then(r => r.ok ? r.json() : null)
]).then(([ad, gen]) => {
    if (ad?.pdfPath) {
        document.querySelectorAll('a[href*="Seever_AD"]').forEach(a => {
            a.href = ad.pdfPath;
        });
    }
    if (gen?.pdfPath) {
        document.querySelectorAll('a[href*="Seever_General"]').forEach(a => {
            a.href = gen.pdfPath;
        });
    }
}).catch(() => {});