const jwt = require("jsonwebtoken");
const User = require('../models/UserModule');

module.exports = isAdminAuth = async (req,res,next)=> {
    if(!req.headers.token || req.headers.token === "undefined"){
        res.status(402).send("Unauthorized Access")
    }else{
        try {
            const decoded = jwt.verify(req.headers.token, process.env.TOKEN || 'yourSecretKey');
            
            if(!decoded.userName || !decoded._id){
                res.status(402).send("Unauthorized Access")
            }else{
                const user = await User.findById(decoded._id).select('userName role department').lean();
                const currentRole = (user?.role || '').toLowerCase();
                if(!user || !['admin', 'superadmin'].includes(currentRole)){
                    return res.status(402).send("Unauthorized Access");
                }
                // Set both userDetails (legacy) and user (for createdBy)
                req.userDetails = { ...decoded, role: user.role };
                req.user = {
                    _id: user._id,
                    userName: user.userName,
                    role: user.role,
                    department: user.department
                };
                next();
            }
        } catch (err) {
            res.status(402).send("Unauthorized Access")
        }
    }
}