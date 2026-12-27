const mongoose = require('mongoose')
const User = require("../models/UserModule")
const bcrypt = require('bcrypt');
const jwt = require("jsonwebtoken")

const ALLOWED_ROLES = ['superadmin', 'admin', 'user'];

class UserController{
    async getUser (req,res){
        const isSuperAdmin = (req.user?.role || '').toLowerCase() === 'superadmin';
        const filter = isSuperAdmin ? {} : { role: { $ne: 'superadmin' } };
        User.find(filter, '-password')
        .then(response=>{
            res.status(200).send({msg:"success",result:response})
        })
        
    }

    async createUser(req,res){
        const {userName, password, department, role} = req.body;
        if(!userName || !password || !department || !role){
            return res.status(400).send("Bad Request");
        }
        const normalizedRole = String(role).trim().toLowerCase();
        if(!ALLOWED_ROLES.includes(normalizedRole)){
            return res.status(400).send("Invalid role specified");
        }
        if(normalizedRole === 'superadmin' && (req.user?.role || '').toLowerCase() !== 'superadmin'){
            return res.status(403).send("Only Super Admin can create a Super Admin user");
        }

        let hashPassword = await bcrypt.hash(req.body.password, 10)
        User.findOne({userName})
        .then(response=>{
            if(response){
                res.status(400).send("User already exist")
            }else{
                const newUser = new User({
                    userName,
                    department,
                    role: normalizedRole,
                    password:hashPassword
                })
                newUser.save()
                .then(savedUser=>{
                    const safeUser = {
                        _id: savedUser._id,
                        userName: savedUser.userName,
                        department: savedUser.department,
                        role: savedUser.role
                    };
                    res.status(201).send({msg:"success",result:safeUser})
                })
                .catch(err=>{
                    res.status(500).send("Couldn't save something went wrong")
                })
            }
        })
    }

    async updateUserRole(req, res){
        try {
            const userId = req.params.id || req.body.userId;
            const role = String(req.body.role || '').trim().toLowerCase();

            if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
                return res.status(400).send("Valid userId is required");
            }
            if (!ALLOWED_ROLES.includes(role)) {
                return res.status(400).send("Invalid role. Must be superadmin, admin, or user");
            }

            const targetUser = await User.findById(userId);
            if (!targetUser) {
                return res.status(404).send("User not found");
            }

            if (String(req.user._id) === String(targetUser._id) && role !== 'superadmin') {
                return res.status(400).send("You cannot demote your own Super Admin account");
            }

            if (targetUser.role === 'superadmin' && role !== 'superadmin') {
                const superAdminCount = await User.countDocuments({ role: 'superadmin' });
                if (superAdminCount <= 1) {
                    return res.status(400).send("At least one Super Admin must remain in the system");
                }
            }

            targetUser.role = role;
            await targetUser.save();

            return res.status(200).send({
                msg: "success",
                result: {
                    _id: targetUser._id,
                    userName: targetUser.userName,
                    department: targetUser.department,
                    role: targetUser.role
                }
            });
        } catch (err) {
            console.error("updateUserRole error:", err);
            return res.status(500).send("Couldn't update user role");
        }
    }

    async loginUser(req,res){
        if(!req.body.userName || !req.body.password){
            res.status(400).send("Bad Request")
        }else{
            User.findOne({userName:req.body.userName})
            .then(async response=>{
                if(response){
                    const hashPassword = await bcrypt.compare(req.body.password,response.password)
                    if(hashPassword){
                        //log in success
                        var token = jwt.sign(
                            { userName: req.body.userName,_id:response._id,role:response.role },
                            process.env.TOKEN || 'yourSecretKey'
                        );
                        const safeUserInfo = {
                            _id: response._id,
                            userName: response.userName,
                            department: response.department,
                            role: response.role
                        };
                        res.status(201).send({msg:"success",result:{token,role:response.role,userInfo:safeUserInfo}})
                    }else{
                        //log in failed
                        res.status(400).send("Incorrect Password")
                    }
                }else{
                    res.status(400).send("User doesn't exist")
                }
            })
            
        }
    }

    async deleteUsers(req,res){
        let {array} = req.body;
        if(!req.body.array || !Array.isArray(req.body.array) || req.body.array.length === 0){
            return res.status(400).send("Data Missing");
        }
        try {
            const ids = array.map(item=>mongoose.Types.ObjectId(item));
            if (req.user && ids.some(id => String(id) === String(req.user._id))) {
                return res.status(400).send("You cannot delete your own account");
            }

            const targets = await User.find({ _id: { $in: ids } }).select('role').lean();
            const includesSuperAdmin = targets.some(u => (u.role || '').toLowerCase() === 'superadmin');
            if (includesSuperAdmin && (req.user?.role || '').toLowerCase() !== 'superadmin') {
                return res.status(403).send("Only Super Admin can delete a Super Admin user");
            }
            if (includesSuperAdmin) {
                const totalSuperAdmins = await User.countDocuments({ role: 'superadmin' });
                const deletedSuperAdmins = targets.filter(u => (u.role || '').toLowerCase() === 'superadmin').length;
                if (totalSuperAdmins - deletedSuperAdmins < 1) {
                    return res.status(400).send("At least one Super Admin must remain in the system");
                }
            }

            const response = await User.deleteMany({_id: { $in: ids}});
            if(response.deletedCount > 0){
                res.status(200).send({msg:"success",result:"Deleted"})
            }else{
                res.status(400).send("Not deleted")
            }
        } catch (err) {
            return res.status(500).send("Couldn't delete users");
        }
    }
}

const userController = new UserController();
module.exports=userController;