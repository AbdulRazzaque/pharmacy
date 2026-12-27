const express = require('express')
const router = express.Router();
const userController = require('../controllers/userController')
const isAdminAuth = require("../middlewares/isAdminAuth")
const isSuperAdminAuth = require("../middlewares/isSuperAdminAuth")

router.get('/',isAdminAuth,userController.getUser)
router.post('/createUser',isAdminAuth,userController.createUser)
router.put('/updateUserRole',isSuperAdminAuth,userController.updateUserRole)
router.patch('/:id/role',isSuperAdminAuth,userController.updateUserRole)
router.post('/deleteUsers',isAdminAuth,userController.deleteUsers)
router.post('/loginUser',userController.loginUser)

module.exports=router;