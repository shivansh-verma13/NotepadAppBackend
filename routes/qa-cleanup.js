import {Router} from "express";
import {compare} from "bcrypt";
import {UserModel} from "../models/user.js";
import {verifySession} from "../utils/token-manager.js";
import {COOKIE_NAME} from "../utils/constants.js";

// Temporary operator-enabled cleanup for disposable hosted rehearsal accounts.
// The normal request boundary, signed session and password all remain required.
export function createQaCleanupRouter({users=UserModel,authenticate=verifySession,check=compare}={}) {
  const router=Router();
  router.post("/",authenticate,async(req,res,next)=>{
    try {
      const {password}=req.body??{};
      if(typeof password!=="string"||password.length<6||Buffer.byteLength(password)>72)return res.sendStatus(400);
      const id=res.locals.jwtData.id;
      const user=await users.findById(id).select("username password").lean();
      if(!user||!/^vmqa_[a-f0-9]{12}$/.test(user.username)||!await check(password,user.password))return res.sendStatus(403);
      const result=await users.deleteOne({_id:id,username:user.username,password:user.password});
      if(result.deletedCount!==1)return res.sendStatus(409);
      res.clearCookie(COOKIE_NAME,req.app.locals.cookieOptions).sendStatus(204);
    }catch(error){next(error);}
  });
  return router;
}
