export function bindFormSubmit(form, button, submit) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  // A sandbox without allow-forms can block native submission before the submit event.
  button.addEventListener('click', (event) => {
    event.preventDefault();
    if (form.reportValidity()) submit();
  });
}
