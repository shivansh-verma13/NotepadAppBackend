import { body, validationResult } from "express-validator";

export const validate = (validations) => async (req, res, next) => {
  for (const validation of validations) await validation.run(req);
  if (validationResult(req).isEmpty()) return next();
  // Never echo submitted values (especially passwords) in errors.
  return res.status(422).json({ message: "Invalid account details" });
};

export const loginValidator = [
  body("accountId").optional().isString().bail().matches(/^[a-f0-9]{24}$/),
  body("username").isString().bail().trim().isLength({ min: 1, max: 100 }),
  body("password").isString().bail().isLength({ min: 6, max: 72 }).bail()
    .custom(value => Buffer.byteLength(value, "utf8") <= 72),
];
// New passwords are held to a longer minimum. Sign-in keeps accepting older short ones.
export const NEW_PASSWORD_MIN = 12;
export const registerValidator = [
  body("name").isString().bail().trim().isLength({ min: 1, max: 100 }),
  ...loginValidator,
  body("password").isString().bail().isLength({ min: NEW_PASSWORD_MIN }),
];
