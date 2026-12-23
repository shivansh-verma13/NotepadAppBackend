import express from "express";
import userRoutes from "./userRoutes.js";
import noteRoutes from "./noteRoutes.js";
import looseEndRoutes from "./looseEndRoutes.js";

const router = express.Router();

router.use("/user", userRoutes);
router.use("/notes", noteRoutes);
router.use("/loose-ends", looseEndRoutes);

export default router;
