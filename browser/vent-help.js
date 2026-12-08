(() => {
  const box = document.querySelector('#ventHelp');
  const steps = box.querySelector('#ventHelpSteps');
  const answer = box.querySelector('#ventAiAnswer');
  const ask = box.querySelector('#ventAiHelp');
  const copy = {
    en: {
      business:['Choose the business category and enter its name and the ZIP where it happened.','Describe what happened. Continue to text, then press Send on your phone. The vent starts private.'],
      other:['Enter the service provider’s name and ZIP. Select Other if none of the categories fit.','Describe what happened. Continue to text, then press Send on your phone. The vent starts private.'],
      local:['Fill in the category, name, ZIP and issue without a checkout code. Continue to text and press Send.','Reply POST with the code from the confirmation text. If approved, an excerpt appears in the public ZIP feed.','Reply REMOVE with that code to hide it, or RESOLVED to close and hide it.'],
      loading:'Getting help…', unavailable:'AI help is unavailable. You can still follow the steps above.',
    },
    es: {
      business:['Elige la categoría e indica el nombre del negocio y el código postal donde ocurrió.','Describe lo ocurrido. Continúa al mensaje y pulsa Enviar en tu teléfono. La queja empieza en privado.'],
      other:['Escribe el nombre y código postal del proveedor. Elige Otro si ninguna categoría corresponde.','Describe lo ocurrido. Continúa al mensaje y pulsa Enviar en tu teléfono. La queja empieza en privado.'],
      local:['Indica la categoría, el nombre, el código postal y lo ocurrido sin usar código de caja. Continúa al mensaje y pulsa Enviar.','Responde POST con el código del mensaje de confirmación. Si se aprueba, el extracto aparecerá en el tablón público.','Responde REMOVE con ese código para ocultarla, o RESOLVED para cerrarla y ocultarla.'],
      loading:'Buscando ayuda…', unavailable:'La ayuda con IA no está disponible. Puedes seguir los pasos de arriba.',
    },
  };
  let topic, version = 0;
  const language = () => document.documentElement.lang === 'es' ? 'es' : 'en';
  function render() {
    version++; answer.textContent = ''; ask.disabled = false;
    if (!topic) return;
    const list = document.createElement('ol');
    for (const step of copy[language()][topic]) {
      const item = document.createElement('li'); item.textContent = step; list.append(item);
    }
    steps.replaceChildren(list); ask.hidden = false;
  }
  box.querySelectorAll('[data-help-topic]').forEach(btn => btn.addEventListener('click', () => {
    topic = btn.dataset.helpTopic;
    box.querySelectorAll('[data-help-topic]').forEach(item => item.setAttribute('aria-pressed', String(item === btn)));
    render();
  }));
  document.addEventListener('venttext:language', render);
  ask.addEventListener('click', async () => {
    const id = ++version, lang = language();
    ask.disabled = true; answer.textContent = copy[lang].loading;
    try {
      const response = await fetch('/api/help/vent?' + new URLSearchParams({topic,lang}));
      if (!response.ok) throw Error('Unavailable');
      const data = await response.json();
      if (id === version) answer.textContent = data.answer;
    } catch {
      if (id === version) answer.textContent = copy[lang].unavailable;
    } finally { if (id === version) ask.disabled = false; }
  });
})();
