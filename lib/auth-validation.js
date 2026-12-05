function getEmailError(email) {
  const emailParts = email.split("@");
  if (emailParts.length !== 2 || emailParts[0] === "" || emailParts[1] !== "drexel.edu") {
    return "Enter a valid Drexel University email address.";
  }

  if (/[^a-z0-9]/.test(emailParts[0])) {
    return "Make sure to use a valid Drexel email address.";
  }
  return null;
}

function getPasswordError(password) {
  const specialCharacters = "!@#$%^&*()-_=+[]{};:'\",.<>/?\\|`~";
  const hasUppercase = /[A-Z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const hasSpecial = Array.from(password).some(character => specialCharacters.includes(character));

  if (password.length < 8 || !hasUppercase || !hasNumber || !hasSpecial) {
    return {
      error: "Use at least 8 characters, one uppercase letter, one number, and one special character."
    };
  }
  if (Buffer.byteLength(password, "utf8") > 72) {
    return {
      code: "PASSWORD_TOO_LONG",
      error: "Your password is too long. Shorten it and try again."
    };
  }
  return null;
}

module.exports = { getEmailError, getPasswordError };
