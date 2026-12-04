// test-loader.js - ВРЕМЕННЫЙ файл для проверки карты, пока data-filters.js не готов.
// Что делает: по кнопке "Загрузить JSON" открывает выбор файла, читает JSON и отдаёт его в window.updateGraph.
// Это копия части задачи Обуховой (зона web-map/data-filters.js) - после теста файл убрать из index.html и удалить.

(function () {
  var uploadBtn = document.getElementById('btn-upload-json');
  var fileInput = document.getElementById('json-file-input');
  var errorBanner = document.getElementById('error-banner');
  var errorMessage = document.getElementById('error-message');
  var closeErrorBtn = document.getElementById('btn-close-error');
  var lastUpdated = document.getElementById('last-updated');

  if (!uploadBtn || !fileInput) return;   // страница без нужных кнопок - молча выходим

  // Кнопка открывает системное окно выбора файла.
  uploadBtn.addEventListener('click', function () {
    fileInput.click();
  });

  // Пользователь выбрал файл - читаем его как текст и пробуем разобрать JSON.
  fileInput.addEventListener('change', function () {
    var file = fileInput.files && fileInput.files[0];
    if (!file) return;

    var reader = new FileReader();
    reader.onload = function () {
      loadText(reader.result, file.name);
    };
    reader.onerror = function () {
      showError('Не удалось прочитать файл');
    };
    reader.readAsText(file, 'UTF-8');

    fileInput.value = '';   // чтобы тот же файл можно было выбрать повторно
  });

  // loadText(text) - разбирает JSON и передаёт данные графу; битый файл показывает ошибку, а не роняет страницу.
  function loadText(text, fileName) {
    if (!text || !text.trim()) {
      showError('Файл пустой');
      return;
    }

    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      showError('Файл JSON повреждён: ' + e.message);
      return;
    }

    if (!data || typeof data !== 'object') {
      showError('В файле не JSON-объект состояния');
      return;
    }

    hideError();
    window.updateGraph(data);                         // основной вход карты
    if (lastUpdated) lastUpdated.textContent = fileName || new Date().toLocaleTimeString();
  }

  // showError(message) - показывает красную плашку с текстом ошибки.
  function showError(message) {
    if (!errorBanner) return;
    if (errorMessage) errorMessage.textContent = message;
    errorBanner.classList.remove('hidden');
  }

  // hideError() - прячет плашку ошибки.
  function hideError() {
    if (errorBanner) errorBanner.classList.add('hidden');
  }

  if (closeErrorBtn) closeErrorBtn.addEventListener('click', hideError);
})();
