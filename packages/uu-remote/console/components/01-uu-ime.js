/* official.uu-remote — Built-in Offline Pinyin IME Engine (3,755 GB2312 Chars + Phrases + Shorthand) */
(function () {
  'use strict';

  const SYLLABLES = {"a":"啊阿","ai":"爱埃挨哎唉哀皑癌蔼矮艾碍隘","an":"安案鞍氨俺按暗岸胺","ang":"肮昂盎","ao":"凹敖熬翱袄傲奥懊澳","ba":"吧把爸八芭捌扒叭笆疤巴拔跋靶耙坝霸罢","bai":"白百败柏摆佰拜稗","ban":"斑班搬扳般颁板版扮拌伴瓣半办绊","bang":"邦帮梆榜膀绑棒磅蚌镑傍谤","bao":"报保苞胞包褒剥薄雹堡饱宝抱暴豹鲍爆","bei":"被北杯碑悲卑辈背贝钡倍狈备惫焙","ben":"本奔苯笨","beng":"崩绷甭泵蹦迸","bi":"比闭逼鼻鄙笔彼碧蓖蔽毕毙毖币庇痹敝弊必辟壁臂避陛","bian":"便边鞭编贬扁变卞辨辩辫遍","biao":"表标彪膘","bie":"别鳖憋瘪","bin":"彬斌濒滨宾摈","bing":"并兵冰柄丙秉饼炳病","bo":"玻菠播拨钵波博勃搏铂箔伯帛舶脖膊渤泊驳","bu":"不部布捕卜哺补埠步簿怖","ca":"擦","cai":"才猜裁材财睬踩采彩菜蔡","can":"参餐蚕残惭惨灿","cang":"苍舱仓沧藏","cao":"操糙槽曹草","ce":"测厕策侧册","ceng":"层蹭","cha":"差查插叉茬茶碴搽察岔诧","chai":"差拆柴豺","chan":"产搀掺蝉馋谗缠铲阐颤","chang":"长场常昌猖尝偿肠厂敞畅唱倡","chao":"超抄钞朝嘲潮巢吵炒","che":"车扯撤掣彻澈","chen":"郴臣辰尘晨忱沉陈趁衬","cheng":"成程撑称城橙呈乘惩澄诚承逞骋秤","chi":"吃痴持匙池迟弛驰耻齿侈尺赤翅斥炽","chong":"重充冲虫崇宠","chou":"抽酬畴踌稠愁筹仇绸瞅丑臭","chu":"出处除初橱厨躇锄雏滁楚础储矗搐触","chuai":"揣","chuan":"传川穿椽船喘串","chuang":"窗疮幢床闯创","chui":"吹炊捶锤垂","chun":"春椿醇唇淳纯蠢","chuo":"戳绰","ci":"此次疵茨磁雌辞慈瓷词刺赐","cong":"从聪葱囱匆丛","cou":"凑","cu":"粗醋簇促","cuan":"蹿篡窜","cui":"摧崔催脆瘁粹淬翠","cun":"存村寸","cuo":"错磋撮搓措挫","da":"大打搭达答瘩","dai":"代呆歹傣戴带殆贷袋待逮怠","dan":"弹单但耽担丹郸掸胆旦氮惮淡诞蛋","dang":"当挡党荡档","dao":"到道刀捣蹈倒岛祷导稻悼盗","de":"的地得德","deng":"等蹬灯登瞪凳邓","di":"的地第底堤低滴迪敌笛狄涤翟嫡抵蒂帝弟递缔","dian":"点电颠掂滇碘典靛垫佃甸店惦奠淀殿","diao":"调碉叼雕凋刁掉吊钓","die":"跌爹碟蝶迭谍叠","ding":"定顶丁盯叮钉鼎锭订","diu":"丢","dong":"动东冬董懂栋侗恫冻洞","dou":"都兜抖斗陡豆逗痘","du":"都度督毒犊独读堵睹赌杜镀肚渡妒","duan":"端短锻段断缎","dui":"对堆兑队","dun":"墩吨蹲敦顿囤钝盾遁","duo":"多掇哆夺垛躲朵跺舵剁惰堕","e":"蛾峨鹅俄额讹娥恶厄扼遏鄂饿","en":"嗯恩","er":"而二儿耳尔饵洱贰","fa":"发法罚筏伐乏阀珐","fan":"反返藩帆番翻樊矾钒繁凡烦范贩犯饭泛","fang":"方放坊芳肪房防妨仿访纺","fei":"菲非啡飞肥匪诽吠肺废沸费","fen":"分芬酚吩氛纷坟焚汾粉奋份忿愤粪","feng":"风丰封枫蜂峰锋疯烽逢冯缝讽奉凤","fo":"佛","fou":"否","fu":"服复夫敷肤孵扶拂辐幅氟符伏俘浮涪福袱弗甫抚辅俯釜斧脯腑府腐赴副覆赋傅付阜父腹负富讣附妇缚咐","ga":"噶嘎","gai":"改该概钙盖溉","gan":"感干甘杆柑竿肝赶秆敢赣","gang":"冈刚钢缸肛纲岗港杠","gao":"高篙皋膏羔糕搞镐稿告","ge":"个各哥歌搁戈鸽胳疙割革葛格蛤阁隔铬","gei":"给","gen":"根跟","geng":"更耕庚羹埂耿梗","gong":"公工共功攻恭龚供躬宫弓巩汞拱贡","gou":"构钩勾沟苟狗垢购够","gu":"辜菇咕箍估沽孤姑鼓古蛊骨谷股故顾固雇","gua":"刮瓜剐寡挂褂","guai":"乖拐怪","guan":"关棺官冠观管馆罐惯灌贯","guang":"光广逛","gui":"瑰规圭硅归龟闺轨鬼诡癸桂柜跪贵刽","gun":"辊滚棍","guo":"国过果锅郭裹","ha":"哈","hai":"还海骸孩氦亥害骇","han":"酣憨邯韩含涵寒函喊罕翰撼捍旱憾悍焊汗汉","hang":"行夯杭航","hao":"好壕嚎豪毫郝耗号浩","he":"和何合呵喝荷菏核禾盒貉阂河涸赫褐鹤贺","hei":"嘿黑","hen":"很痕狠恨","heng":"哼亨横衡恒","hong":"轰哄烘虹鸿洪宏弘红","hou":"后喉侯猴吼厚候","hu":"呼乎忽瑚壶葫胡蝴狐糊湖弧虎唬护互沪户","hua":"话化华花哗猾滑画划","huai":"槐徊怀淮坏","huan":"还换欢环桓缓患唤痪豢焕涣宦幻","huang":"荒慌黄磺蝗簧皇凰惶煌晃幌恍谎","hui":"会回恢灰挥辉徽蛔毁悔慧卉惠晦贿秽烩汇讳诲绘","hun":"荤昏婚魂浑混","huo":"活或豁伙火获惑霍货祸","ji":"系给己机几计及记继击圾基畸稽积箕肌饥迹激讥鸡姬绩缉吉极棘辑籍集急疾汲即嫉级挤脊蓟技冀季伎祭剂悸济寄寂既忌际妓纪","jia":"家加假嘉枷夹佳荚颊贾甲钾稼价架驾嫁","jian":"见间件建检键歼监坚尖笺煎兼肩艰奸缄茧柬碱硷拣捡简俭剪减荐槛鉴践贱箭健舰剑饯渐溅涧","jiang":"将僵姜浆江疆蒋桨奖讲匠酱降","jiao":"觉教叫交脚蕉椒礁焦胶郊浇骄娇嚼搅铰矫侥狡角饺缴绞剿酵轿较窖","jie":"界解接揭皆秸街阶截劫节桔杰捷睫竭洁结姐戒藉芥借介疥诫届","jin":"进金今巾筋斤津襟紧锦仅谨靳晋禁近烬浸尽劲","jing":"经京荆兢茎睛晶鲸惊精粳井警景颈静境敬镜径痉靖竟竞净","jiong":"炯窘","jiu":"就九揪究纠玖韭久灸酒厩救旧臼舅咎疚","ju":"拒具鞠拘狙疽居驹菊局咀矩举沮聚据巨距踞锯俱句惧炬剧","juan":"捐鹃娟倦眷卷绢","jue":"觉绝撅攫抉掘倔爵决诀","jun":"军均菌钧君峻俊竣浚郡骏","ka":"卡喀咖咯","kai":"开揩楷凯慨","kan":"看刊堪勘坎砍","kang":"康慷糠扛抗亢炕","kao":"考拷烤靠","ke":"可科坷苛柯棵磕颗壳咳渴克刻客课","ken":"肯啃垦恳","keng":"坑吭","kong":"空恐孔控","kou":"口抠扣寇","ku":"苦枯哭窟酷库裤","kua":"夸垮挎跨胯","kuai":"会快块筷侩","kuan":"宽款","kuang":"匡筐狂框矿眶旷况","kui":"亏盔岿窥葵奎魁傀馈愧溃","kun":"坤昆捆困","kuo":"括扩廓阔","la":"啦拉垃喇蜡腊辣","lai":"来莱赖","lan":"蓝婪栏拦篮阑兰澜谰揽览懒缆烂滥","lang":"琅榔狼廊郎朗浪","lao":"老捞劳牢佬姥酪烙涝","le":"了勒乐","lei":"雷镭蕾磊累儡垒擂肋类泪","leng":"棱楞冷","li":"里理力立利厘梨犁黎篱狸离漓李鲤礼莉荔吏栗丽厉励砾历傈例俐痢粒沥隶璃哩","lia":"俩","lian":"联莲连镰廉怜涟帘敛脸链恋炼练","liang":"两粮凉梁粱良辆量晾亮谅","liao":"了撩聊僚疗燎寥辽潦撂镣廖料","lie":"列裂烈劣猎","lin":"林琳磷霖临邻鳞淋凛赁吝拎","ling":"玲菱零龄铃伶羚凌灵陵岭领另令","liu":"流溜琉榴硫馏留刘瘤柳六","long":"龙聋咙笼窿隆垄拢陇","lou":"楼娄搂篓漏陋","lu":"绿路露陆录芦卢颅庐炉掳卤虏鲁麓碌赂鹿潞禄戮","lv":"绿率虑律旅履驴吕铝侣屡缕氯滤","luan":"峦挛孪滦卵乱","lve":"略掠","lun":"论抡轮伦仑沦纶","luo":"罗萝螺逻锣箩骡裸落洛骆络","ma":"吗嘛妈码马麻玛蚂骂","mai":"埋买麦卖迈脉","man":"慢瞒馒蛮满蔓曼漫谩","mang":"芒茫盲氓忙莽","mao":"毛猫茅锚矛铆卯茂冒帽貌贸","me":"么","mei":"没美玫枚梅酶霉煤眉媒镁每昧寐妹媚","men":"们门闷","meng":"萌蒙檬盟锰猛梦孟","mi":"眯醚靡糜迷谜弥米秘觅泌蜜密幂","mian":"面缅棉眠绵冕免勉娩","miao":"苗描瞄藐秒渺庙妙","mie":"蔑灭","min":"民抿皿敏悯闽","ming":"明名命螟鸣铭","miu":"谬","mo":"没模摸摹蘑膜磨摩魔抹末莫墨默沫漠寞陌","mou":"谋牟某","mu":"目拇牡亩姆母墓暮幕募慕木睦牧穆","na":"哪那拿呐钠娜纳","nai":"氖乃奶耐奈","nan":"难南男","nang":"囊","nao":"挠脑恼闹淖","ne":"呢","nei":"那内馁","nen":"嫩","neng":"能","ni":"你妮霓倪泥尼拟匿腻逆溺","nian":"年蔫拈碾撵捻念","niang":"娘酿","niao":"鸟尿","nie":"捏聂孽啮镊镍涅","nin":"您","ning":"柠狞凝宁拧泞","niu":"牛扭钮纽","nong":"脓浓农弄","nu":"怒奴努女","nv":"女","nuan":"暖","nve":"虐疟","nuo":"挪懦糯诺","o":"哦","ou":"偶欧鸥殴藕呕沤","pa":"啪趴爬帕怕琶","pai":"拍排牌徘湃派","pan":"盘攀潘磐盼畔判叛","pang":"乓庞旁耪胖","pao":"跑抛咆刨炮袍泡","pei":"配呸胚培裴赔陪佩沛","pen":"喷盆","peng":"砰抨烹澎彭蓬棚硼篷膨朋鹏捧碰","pi":"批坯砒霹披劈琵毗啤脾疲皮匹痞僻屁譬","pian":"便片篇偏骗","piao":"飘漂瓢票","pie":"撇瞥","pin":"拼频贫品聘","ping":"平屏乒坪苹萍凭瓶评","po":"坡泼颇婆破魄迫粕","pou":"剖","pu":"扑铺仆莆葡菩蒲埔朴圃普浦谱曝瀑","qi":"起其气期欺栖戚妻七凄漆柒沏棋奇歧畦崎脐齐旗祈祁骑岂乞企启契砌器迄弃汽泣讫","qia":"卡掐恰洽","qian":"前牵扦钎铅千迁签仟谦乾黔钱钳潜遣浅谴堑嵌欠歉","qiang":"枪呛腔羌墙蔷强抢","qiao":"橇锹敲悄桥瞧乔侨巧鞘撬翘峭俏窍","qie":"切茄且怯窃","qin":"亲钦侵秦琴勤芹擒禽寝沁","qing":"情清请青轻氢倾卿擎晴氰顷庆","qiong":"琼穷","qiu":"秋丘邱球求囚酋泅","qu":"去取趋区蛆曲躯屈驱渠娶龋趣","quan":"全圈颧权醛泉痊拳犬券劝","que":"却确缺炔瘸鹊榷雀","qun":"裙群","ran":"然燃冉染","rang":"让瓤壤攘嚷","rao":"饶扰绕","re":"惹热","ren":"人任认壬仁忍韧刃妊纫","reng":"扔仍","ri":"日","rong":"戎茸蓉荣融熔溶容绒冗","rou":"揉柔肉","ru":"如入茹蠕儒孺辱乳汝褥","ruan":"软阮","rui":"蕊瑞锐","run":"闰润","ruo":"若弱","sa":"撒洒萨","sai":"腮鳃塞赛","san":"三叁伞散","sang":"桑嗓丧","sao":"搔骚扫嫂","se":"色瑟涩","sen":"森","seng":"僧","sha":"莎砂杀刹沙纱傻啥煞","shai":"筛晒","shan":"山删珊苫杉煽衫闪陕擅赡膳善汕扇缮","shang":"上墒伤商赏晌尚裳","shao":"少梢捎稍烧芍勺韶哨邵绍","she":"奢赊蛇舌舍赦摄射慑涉社设","shen":"参什身神审砷申呻伸深娠绅沈婶甚肾慎渗","sheng":"省生声甥牲升绳盛剩胜圣","shi":"是时事十实什使世市师试始式失狮施湿诗尸虱石拾食蚀识史矢屎驶示士柿拭誓逝势嗜噬适仕侍释饰氏恃室视","shou":"手受收首守寿授售瘦兽","shu":"数书竖输署蔬枢梳殊抒叔舒淑疏赎孰熟薯暑曙蜀黍鼠属术述树束戍墅庶漱恕","shua":"刷耍","shuai":"摔衰甩帅","shuan":"栓拴","shuang":"霜双爽","shui":"谁水睡税","shun":"吮瞬顺舜","shuo":"说硕朔烁","si":"四死司斯撕嘶思私丝肆寺嗣伺似饲巳","song":"送松耸怂颂宋讼诵","sou":"搜艘擞嗽","su":"苏酥俗素速粟僳塑溯宿诉肃","suan":"算酸蒜","sui":"虽隋随绥髓碎岁穗遂隧祟","sun":"孙损笋","suo":"所蓑梭唆缩琐索锁","ta":"他她它塌塔獭挞蹋踏","tai":"太台胎苔抬泰酞态汰","tan":"弹坍摊贪瘫滩坛檀痰潭谭谈坦毯袒碳探叹炭","tang":"汤塘搪堂棠膛唐糖倘躺淌趟烫","tao":"掏涛滔绦萄桃逃淘陶讨套","te":"特","teng":"藤腾疼誊","ti":"体提题替梯剔踢锑蹄啼嚏惕涕剃屉","tian":"天添填田甜恬舔腆","tiao":"调挑条迢眺跳","tie":"贴铁帖","ting":"听停厅烃汀廷亭庭挺艇","tong":"同通统桐酮瞳铜彤童桶捅筒痛","tou":"头偷投透","tu":"凸秃突图徒途涂屠土吐兔","tuan":"湍团","tui":"推颓腿蜕褪退","tun":"吞屯臀","tuo":"拖托脱鸵陀驮驼椭妥拓唾","wa":"挖哇蛙洼娃瓦袜","wai":"外歪","wan":"万完豌弯湾玩顽丸烷碗挽晚皖惋宛婉腕","wang":"王望汪亡枉网往旺忘妄","wei":"为位威巍微危韦违桅围唯惟潍维苇萎委伟伪尾纬未蔚味畏胃喂魏渭谓尉慰卫","wen":"文问瘟温蚊闻纹吻稳紊","weng":"嗡翁瓮","wo":"我挝蜗涡窝斡卧握沃","wu":"无五务物巫呜钨乌污诬屋芜梧吾吴毋武捂午舞伍侮坞戊雾晤勿悟误","xi":"系西析昔熙硒矽晰嘻吸锡牺稀息希悉膝夕惜熄烯溪汐犀檄袭席习媳喜铣洗隙戏细","xia":"下瞎虾匣霞辖暇峡侠狭厦夏吓","xian":"现先线掀锨仙鲜纤咸贤衔舷闲涎弦嫌显险献县腺馅羡宪陷限","xiang":"想向相象厢镶香箱襄湘乡翔祥详响享项巷橡像","xiao":"小笑消萧硝霄削哮嚣销宵淆晓孝校肖啸效","xie":"些谢楔歇蝎鞋协挟携邪斜胁谐写械卸蟹懈泄泻屑","xin":"心新信辛薪芯锌欣忻衅","xing":"省行性型星腥猩惺兴刑形邢醒幸杏姓","xiong":"兄凶胸匈汹雄熊","xiu":"修休羞朽嗅锈秀袖绣","xu":"许续需墟戌虚嘘须徐蓄酗叙旭序畜恤絮婿绪","xuan":"轩喧宣悬旋玄选癣眩绚","xue":"学靴薛穴雪血","xun":"勋熏循旬询寻驯巡殉汛训讯逊迅","ya":"呀压牙押鸦鸭丫芽蚜崖衙涯雅哑亚讶","yan":"眼焉咽阉烟淹盐严研蜒岩延言颜阎炎沿奄掩衍演艳堰燕厌砚雁唁彦焰宴谚验","yang":"样殃央鸯秧杨扬佯疡羊洋阳氧仰痒养漾","yao":"要邀腰妖瑶摇尧遥窑谣姚咬舀药耀","ye":"也业页椰噎耶爷野冶掖叶曳腋夜液","yi":"以已意义异一壹医揖铱依伊衣颐夷遗移仪胰疑沂宜姨彝椅蚁倚乙矣艺抑易邑屹亿役臆逸肄疫亦裔毅忆益溢诣议谊译翼翌绎","yin":"因茵荫殷音阴姻吟银淫寅饮尹引隐印","ying":"应英樱婴鹰缨莹萤营荧蝇迎赢盈影颖硬映","yo":"哟","yong":"用拥佣臃痈庸雍踊蛹咏泳涌永恿勇","you":"有又由优右幽悠忧尤邮铀犹油游酉友佑釉诱幼","yu":"于与迂淤盂榆虞愚舆余俞逾鱼愉渝渔隅予娱雨屿禹宇语羽玉域芋郁吁遇喻峪御愈欲狱育誉浴寓裕预豫驭","yuan":"员原鸳渊冤元垣袁援辕园圆猿源缘远苑愿怨院","yue":"月曰约越跃钥岳粤悦阅","yun":"耘云郧匀陨允运蕴酝晕韵孕","za":"匝砸杂","zai":"在再栽哉灾宰载","zan":"暂咱攒赞","zang":"赃脏葬","zao":"遭糟凿藻枣早澡蚤躁噪造皂灶燥","ze":"责择则泽","zei":"贼","zen":"怎","zeng":"增憎曾赠","zha":"扎喳渣札轧铡闸眨栅榨咋乍炸诈","zhai":"摘斋宅窄债寨","zhan":"战瞻毡詹粘沾盏斩辗崭展蘸栈占站湛绽","zhang":"长涨张樟章彰漳掌杖丈帐账仗胀瘴障","zhao":"着招昭找沼赵照罩兆肇召","zhe":"着这者遮折哲蛰辙锗蔗浙","zhen":"真珍斟甄砧臻贞针侦枕疹诊震振镇阵","zheng":"正政蒸挣睁征狰争怔整拯帧症郑证","zhi":"之只知制至直支志置芝枝吱蜘肢脂汁织职植殖执值侄址指止趾旨纸挚掷致帜峙智秩稚质炙痔滞治窒","zhong":"重种中盅忠钟衷终肿仲众","zhou":"舟周州洲诌粥轴肘帚咒皱宙昼骤","zhu":"主住珠株蛛朱猪诸诛逐竹烛煮拄瞩嘱著柱助蛀贮铸筑注祝驻","zhua":"抓爪","zhuai":"拽","zhuan":"传转专砖撰赚篆","zhuang":"桩庄装妆撞壮状","zhui":"椎锥追赘坠缀","zhun":"准谆","zhuo":"着捉拙卓桌琢茁酌啄灼浊","zi":"子自字兹咨资姿滋淄孜紫仔籽滓渍","zong":"总鬃棕踪宗综纵","zou":"走邹奏揍","zu":"租足卒族祖诅阻组","zuan":"钻纂","zui":"最嘴醉罪","zun":"尊遵","zuo":"作做左昨佐柞坐座","dei":"得","lue":"略掠","nue":"虐疟","shei":"谁"};
  const PHRASES = {"jixutuijin":["继续推进"],"jixu":["继续"],"tuijin":["推进"],"tongyizhixing":["同意执行"],"tongyi":["同意"],"zhixing":["执行"],"pizhun":["批准"],"jujue":["拒绝"],"bohui":["驳回"],"shenpi":["审批"],"paoceshi":["跑测试"],"paoceshihuibao":["跑测试并汇报"],"ceshi":["测试"],"ceshitongguo":["测试通过"],"huibaojindu":["汇报进度"],"huizongjindu":["汇总进度"],"jindu":["进度"],"huibao":["汇报"],"xianzanting":["先暂停"],"zanting":["暂停"],"huifu":["恢复"],"zhongduan":["中断"],"tingzhi":["停止"],"buoumao":["布偶猫"],"mianyinmao":["缅因猫"],"xianluomao":["暹罗猫"],"maomao":["猫猫"],"daimashencha":["代码审查"],"daima":["代码"],"shencha":["审查"],"xiufu":["修复"],"xiugai":["修改"],"fenzhi":["分支"],"tijiao":["提交"],"hebing":["合并"],"laqu":["拉取"],"bushu":["部署"],"goujian":["构建"],"baocuo":["报错"],"rizhi":["日志"],"jiancha":["检查"],"paicha":["排查"],"dingwei":["定位"],"fangan":["方案"],"fenxi":["分析"],"shixian":["实现"],"youhua":["优化"],"chonggou":["重构"],"jiekou":["接口"],"peizhi":["配置"],"chajian":["插件"],"shuping":["竖屏"],"hengping":["横屏"],"jianpan":["键盘"],"shurufa":["输入法"],"shurukuang":["输入框"],"yemian":["页面"],"chuangkou":["窗口"],"huihua":["会话"],"xiancheng":["线程"],"xiaoxi":["消息"],"fasong":["发送"],"shanchu":["删除"],"baocun":["保存"],"quxiao":["取消"],"queren":["确认"],"shuaxin":["刷新"],"fanhui":["返回"],"dakai":["打开"],"guanbi":["关闭"],"qiehuan":["切换"],"xuanze":["选择"],"fuzhi":["复制"],"danran":["当然"],"dangran":["当然"],"meiwenti":["没问题"],"wenti":["问题"],"keyide":["可以的"],"keyi":["可以"],"haode":["好的"],"haoba":["好吧"],"shoudao":["收到"],"mingbai":["明白"],"zhidaole":["知道了"],"zhidao":["知道"],"xiexie":["谢谢"],"xinku":["辛苦"],"xinkule":["辛苦了"],"bengkui":["崩溃"],"zhengchang":["正常"],"kanyixia":["看一下"],"kankan":["看看"],"kanxia":["看下"],"bangwo":["帮我"],"bangwokanyixia":["帮我看一下"],"bangwogaiyixia":["帮我改一下"],"gaiyixia":["改一下"],"shiyixia":["试一下"],"shishi":["试试"],"weishenme":["为什么"],"zenmeban":["怎么办"],"zenmeyang":["怎么样"],"zenme":["怎么"],"shenme":["什么"],"nali":["哪里"],"nage":["哪个"],"zhege":["这个"],"zheli":["这里"],"zheyang":["这样"],"nayang":["那样"],"xianzai":["现在"],"yijing":["已经"],"haiyou":["还有"],"haishi":["还是"],"meiyou":["没有"],"buyao":["不要"],"buyong":["不用"],"buxing":["不行"],"budui":["不对"],"bushi":["不是"],"buneng":["不能"],"buhao":["不好"],"xuyao":["需要"],"yinggai":["应该"],"keneng":["可能"],"bixu":["必须"],"zhiyao":["只要"],"zhijie":["直接"],"ruguo":["如果"],"yinwei":["因为"],"suoyi":["所以"],"danshi":["但是"],"huozhe":["或者"],"erqie":["而且"],"suiran":["虽然"],"ranhou":["然后"],"jieguo":["结果"],"zuihou":["最后"],"shouxian":["首先"],"qici":["其次"],"women":["我们"],"nimen":["你们"],"tamen":["他们"],"ziji":["自己"],"dajia":["大家"],"tongshi":["同事"],"diannao":["电脑"],"shouji":["手机"],"yuancheng":["远程"],"wangyi":["网易"],"liulanqi":["浏览器"],"fuwuqi":["服务器"],"shujuku":["数据库"],"huancun":["缓存"],"wenjian":["文件"],"mulu":["目录"],"lujing":["路径"],"bianliang":["变量"],"hanshu":["函数"],"leixing":["类型"],"zujian":["组件"],"yangshi":["样式"],"buju":["布局"],"donghua":["动画"],"liushi":["流式"],"xiangying":["响应"],"chenggong":["成功"],"shibai":["失败"],"cuowu":["错误"],"yichang":["异常"],"chaoshi":["超时"],"chongshi":["重试"],"tiaoshi":["调试"],"yuanyin":["原因"],"jiejue":["解决"],"kaishi":["开始"],"jieshu":["结束"],"wancheng":["完成"],"chuli":["处理"],"dengdai":["等待"],"qingchu":["清楚"],"qingkong":["清空"],"tianjia":["添加"],"xinzeng":["新增"],"gengxin":["更新"],"shengji":["升级"],"banben":["版本"],"dabao":["打包"],"anzhuang":["安装"],"xiezai":["卸载"],"qiyong":["启用"],"jinyong":["禁用"],"moren":["默认"],"zidong":["自动"],"shoudong":["手动"],"quanbu":["全部"],"bufen":["部分"],"dangqian":["当前"],"zuixin":["最新"],"zhiqian":["之前"],"zhihou":["之后"],"shangmian":["上面"],"xiamian":["下面"],"zuobian":["左边"],"youbian":["右边"],"zhongjian":["中间"],"limian":["里面"],"jintian":["今天"],"mingtian":["明天"],"zuotian":["昨天"],"gangcai":["刚才"],"mashang":["马上"],"shaodeng":["稍等"],"yixia":["一下"],"yidian":["一点"],"yiqi":["一起"],"yiyang":["一样"],"yizhi":["一直"],"yiban":["一般"],"feichang":["非常"],"tebie":["特别"],"bijiao":["比较"],"wanquan":["完全"],"jiben":["基本"],"chabuduo":["差不多"],"ganjue":["感觉"],"juede":["觉得"],"xiwang":["希望"],"jianyi":["建议"],"kaolv":["考虑"],"queding":["确定"]};
  const INITIALS = {"jxtj":["继续推进"],"jx":["继续"],"tj":["推进","提交","添加"],"tyzx":["同意执行"],"ty":["同意"],"zx":["执行","最新"],"pz":["批准","配置"],"jj":["拒绝","解决"],"bh":["驳回","不好"],"sp":["审批","竖屏"],"pcs":["跑测试"],"pcshb":["跑测试并汇报"],"cs":["测试","超时","重试"],"cstg":["测试通过"],"hbjd":["汇报进度"],"hzjd":["汇总进度"],"jd":["进度","觉得"],"hb":["汇报","合并","好吧"],"xzt":["先暂停"],"zt":["暂停","昨天"],"hf":["恢复"],"zd":["中断","知道","自动"],"tz":["停止"],"bom":["布偶猫"],"mym":["缅因猫"],"xlm":["暹罗猫"],"mm":["猫猫"],"dmsc":["代码审查"],"dm":["代码"],"sc":["审查","删除"],"xf":["修复"],"xg":["修改"],"fz":["分支","复制"],"lq":["拉取"],"bs":["部署","不是"],"gj":["构建","感觉"],"bc":["报错","保存"],"rz":["日志"],"jc":["检查"],"pc":["排查"],"dw":["定位"],"fa":["方案"],"fx":["分析"],"sx":["实现","刷新","首先"],"yh":["优化"],"cg":["重构","成功"],"jk":["接口"],"cj":["插件"],"hp":["横屏"],"jp":["键盘"],"srf":["输入法"],"srk":["输入框"],"ym":["页面"],"ck":["窗口"],"hh":["会话"],"xc":["线程"],"xx":["消息","谢谢"],"fs":["发送"],"qx":["取消"],"qr":["确认"],"fh":["返回"],"dk":["打开"],"gb":["关闭"],"qh":["切换"],"xz":["选择","现在","新增","卸载"],"dr":["当然"],"mwt":["没问题"],"wt":["问题"],"kyd":["可以的"],"ky":["可以"],"hd":["好的"],"sd":["收到","手动","稍等"],"mb":["明白"],"zdl":["知道了"],"xk":["辛苦"],"xkl":["辛苦了"],"bk":["崩溃"],"zc":["正常"],"kyx":["看一下"],"kk":["看看"],"kx":["看下"],"bw":["帮我"],"bwkyx":["帮我看一下"],"bwgyx":["帮我改一下"],"gyx":["改一下"],"syx":["试一下"],"ss":["试试"],"wsm":["为什么"],"zmb":["怎么办"],"zmy":["怎么样"],"zm":["怎么"],"sm":["什么","上面"],"nl":["哪里"],"ng":["哪个"],"zg":["这个"],"zl":["这里"],"zy":["这样","只要"],"ny":["那样"],"yj":["已经"],"hy":["还有"],"hs":["还是","函数"],"my":["没有"],"by":["不要","不用"],"bx":["不行","必须"],"bd":["不对"],"bn":["不能"],"xy":["需要","响应"],"yg":["应该"],"kn":["可能"],"zj":["直接","自己","组件","中间"],"rg":["如果"],"yw":["因为"],"sy":["所以"],"ds":["但是"],"hz":["或者"],"eq":["而且"],"sr":["虽然"],"rh":["然后"],"jg":["结果"],"zh":["最后","之后"],"qc":["其次","清楚"],"wm":["我们"],"nm":["你们"],"tm":["他们"],"dj":["大家"],"ts":["同事","调试"],"dn":["电脑"],"sj":["手机","升级"],"yc":["远程","异常"],"wy":["网易"],"llq":["浏览器"],"fwq":["服务器"],"sjk":["数据库"],"hc":["缓存"],"wj":["文件"],"ml":["目录"],"lj":["路径"],"bl":["变量"],"lx":["类型"],"ys":["样式"],"bj":["布局","比较"],"dh":["动画"],"ls":["流式"],"sb":["失败"],"cw":["错误"],"yy":["原因","一样"],"ks":["开始"],"js":["结束"],"wc":["完成"],"cl":["处理"],"dd":["等待"],"qk":["清空"],"gx":["更新"],"bb":["版本"],"db":["打包"],"az":["安装"],"qy":["启用"],"jy":["禁用","建议"],"mr":["默认"],"qb":["全部"],"bf":["部分"],"dq":["当前"],"zq":["之前"],"xm":["下面"],"zb":["左边"],"yb":["右边","一般"],"lm":["里面"],"jt":["今天"],"mt":["明天"],"gc":["刚才"],"ms":["马上"],"yx":["一下"],"yd":["一点"],"yq":["一起"],"yz":["一直"],"fc":["非常"],"tb":["特别"],"wq":["完全"],"jb":["基本"],"cbd":["差不多"],"xw":["希望"],"kl":["考虑"],"qd":["确定"]};
  const USER_FREQ_KEY = 'clowder.uuRemote.imeUserFreq';

  const VALID_SYLLABLES = new Set(Object.keys(SYLLABLES));
  const SYLLABLE_PREFIXES = new Set();
  VALID_SYLLABLES.forEach(function (s) {
    for (let i = 1; i <= s.length; i++) SYLLABLE_PREFIXES.add(s.slice(0, i));
  });

  function loadUserFreq() {
    try {
      return JSON.parse(localStorage.getItem(USER_FREQ_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  let userFreq = loadUserFreq();

  function recordPick(word) {
    if (!word) return;
    userFreq[word] = (userFreq[word] || 0) + 1;
    try {
      localStorage.setItem(USER_FREQ_KEY, JSON.stringify(userFreq));
    } catch {
      /* ignore quota */
    }
  }

  function segmentPinyin(raw) {
    const clean = String(raw || '').toLowerCase().replace(/[^a-z']/g, '');
    if (!clean) return [];
    const parts = clean.split("'").filter(Boolean);
    const out = [];
    for (let p = 0; p < parts.length; p++) {
      const chunk = parts[p];
      let pos = 0;
      while (pos < chunk.length) {
        let matched = '';
        for (let len = Math.min(6, chunk.length - pos); len >= 1; len--) {
          const cand = chunk.slice(pos, pos + len);
          if (VALID_SYLLABLES.has(cand)) {
            // Avoid greedy trap like "fangan" -> "fan'gan" vs "fang'an" or "kanyixia" -> "kan'yi'xia"
            const rem = chunk.slice(pos + len);
            if (!rem || SYLLABLE_PREFIXES.has(rem[0])) {
              // Special disambiguation: prefer splitting before vowel if next char has no valid syllable start
              matched = cand;
              break;
            }
          }
        }
        if (matched) {
          out.push({ text: matched, exact: true });
          pos += matched.length;
        } else {
          // Trailing partial prefix (e.g. 'zh', 'sh', 'ch', or single initial)
          let pref = chunk.slice(pos, Math.min(chunk.length, pos + 2));
          if (!SYLLABLE_PREFIXES.has(pref)) pref = chunk[pos];
          out.push({ text: pref, exact: false });
          pos += pref.length;
        }
      }
    }
    return out;
  }

  // The immediate browser fallback only has a small phrase list. Compile its
  // syllable prefixes once so mixed spellings work while the RPC is pending.
  Object.assign(PHRASES, { nihao: ['你好'], zhongguo: ['中国'], beijing: ['北京'], shijie: ['世界'] });
  const phrasePatterns = [];
  for (const [key, words] of Object.entries(PHRASES)) {
    const tokens = segmentPinyin(key);
    if (tokens.length < 2 || !tokens.every((token) => token.exact)) continue;
    const parts = tokens.map(({ text }) => {
      const prefixes = Array.from(text, (_, i) => text.slice(0, i + 1));
      return '(?:' + prefixes.join('|') + ')';
    });
    phrasePatterns.push({ pattern: new RegExp('^' + parts.join("'?") + '$'), words });
  }

  function charsForToken(tok) {
    if (tok.exact && SYLLABLES[tok.text]) return SYLLABLES[tok.text];
    // Prefix match (e.g. 'zh' -> zhi/zhe/zhong/..., 'j' -> ji/jiu/jin/...)
    let acc = '';
    const keys = Object.keys(SYLLABLES);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(tok.text) === 0) {
        acc += SYLLABLES[keys[i]].slice(0, 8);
        if (acc.length >= 32) break;
      }
    }
    return acc;
  }

  function greedyCompose(tokens) {
    let res = '';
    let i = 0;
    while (i < tokens.length) {
      let hit = null;
      let hitSpan = 0;
      for (let span = Math.min(5, tokens.length - i); span >= 2; span--) {
        const slice = tokens.slice(i, i + span);
        const key = slice.map(function (t) { return t.text; }).join('');
        if (PHRASES[key] && PHRASES[key].length) {
          hit = PHRASES[key][0];
          hitSpan = span;
          break;
        }
        if (slice.every(function (t) { return t.text.length === 1; }) && INITIALS[key] && INITIALS[key].length) {
          hit = INITIALS[key][0];
          hitSpan = span;
          break;
        }
      }
      if (hit) {
        res += hit;
        i += hitSpan;
      } else {
        const chs = charsForToken(tokens[i]);
        res += chs ? chs[0] : tokens[i].text;
        i += 1;
      }
    }
    return res;
  }

  function query(rawInput) {
    const clean = String(rawInput || '').toLowerCase().replace(/[^a-z']/g, '');
    if (!clean) return { displayPinyin: '', candidates: [] };
    const tokens = segmentPinyin(clean);
    const displayPinyin = tokens.map(function (t) { return t.text; }).join("'");
    const joined = tokens.map(function (t) { return t.text; }).join('');
    const letterLen = joined.length;
    const seen = new Set();
    const candidates = [];

    function addCand(word, consumeLen) {
      if (!word || seen.has(word)) return;
      seen.add(word);
      candidates.push({ text: word, consume: consumeLen });
    }

    // 1. Exact single-syllable characters first (so "le" -> "了" beats any 2-letter initials!)
    if (clean.indexOf("'") === -1 && VALID_SYLLABLES.has(joined) && SYLLABLES[joined]) {
      const exactChars = Array.from(SYLLABLES[joined]);
      exactChars.sort(function (a, b) {
        return (userFreq[b] || 0) - (userFreq[a] || 0);
      });
      for (let i = 0; i < Math.min(20, exactChars.length); i++) {
        addCand(exactChars[i], letterLen);
      }
    }
    // 2. Exact full-buffer phrases
    if (PHRASES[joined]) {
      PHRASES[joined].forEach(function (w) { addCand(w, letterLen); });
    }
    // 3. Shorthand initials match (e.g. jxtj -> 继续推进, bom -> 布偶猫)
    if (INITIALS[joined]) {
      INITIALS[joined].forEach(function (w) { addCand(w, letterLen); });
    }
    if (letterLen >= 2) {
      const input = clean.replace(/'+/g, "'").replace(/^'|'$/g, '');
      for (const { pattern, words } of phrasePatterns) {
        if (pattern.test(input)) words.forEach((word) => addCand(word, letterLen));
      }
    }
    // 4. Greedy multi-syllable full sentence composition!
    if (tokens.length >= 2) {
      addCand(greedyCompose(tokens), letterLen);
    }
    // 4. Leading multi-syllable prefix phrases (partial commit!)
    for (let span = Math.min(4, tokens.length - 1); span >= 2; span--) {
      const subTokens = tokens.slice(0, span);
      const subKey = subTokens.map(function (t) { return t.text; }).join('');
      const rawConsumed = subTokens.reduce(function (acc, t) { return acc + t.text.length; }, 0);
      if (PHRASES[subKey]) {
        PHRASES[subKey].forEach(function (w) { addCand(w, rawConsumed); });
      }
    }
    // 5. Single-character candidates for the first syllable (ordered by user learning + frequency)
    if (tokens.length > 0) {
      const first = tokens[0];
      const chs = charsForToken(first);
      const arr = Array.from(chs);
      arr.sort(function (a, b) {
        return (userFreq[b] || 0) - (userFreq[a] || 0);
      });
      for (let i = 0; i < Math.min(45, arr.length); i++) {
        addCand(arr[i], first.text.length);
      }
    }

    return {
      displayPinyin: displayPinyin,
      candidates: candidates,
    };
  }

  const apiObj = {
    query: query,
    recordPick: recordPick,
    segmentPinyin: segmentPinyin,
  };

  if (typeof window !== 'undefined') {
    window.__CLOWDER_UU_IME__ = apiObj;
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.__CLOWDER_UU_IME__ = apiObj;
  }
})();
