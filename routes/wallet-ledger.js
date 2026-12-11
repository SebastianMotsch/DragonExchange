const express = require('express');
module.exports = db => {
  const router = express.Router();
  router.get('/', async (req,res) => {
    res.set('Cache-Control','no-store');
    if(!req.session?.userId)return res.status(401).json({error:'Log in to view transactions.'});
    try {
      const result=await db.query('SELECT id,amount_cents,kind,created_at FROM wallet_ledger WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50',[req.session.userId]);
      res.json({entries:result.rows});
    }catch{res.status(503).json({error:'Transaction history is unavailable.'});}
  });
  return router;
};
